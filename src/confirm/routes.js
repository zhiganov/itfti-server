import express, { Router } from 'express';
import { createApi, ProfileError } from '../rules/api.js';
import { recordsEqual } from '../rules/profile.js';
import { guardFetcher } from '../atproto/safeFetch.js';
import { sendPage } from '../auth/mcpOauth.js';
import { isSameOrigin } from '../auth/sameOrigin.js';
import { validPendingId } from './pending.js';
import { diffRecords } from './diff.js';
import { CONFIRM_CSP, GONE_MESSAGE, STALE_MESSAGE, confirmPage, differentAccountPage, loginLinkPage, messagePage } from './page.js';

const page = (res, status, html) => sendPage(res.status(status), html, { csp: CONFIRM_CSP });
const note = (res, status, title, message, extra) => page(res, status, messagePage(title, message, extra));

function originOf(source) {
  try {
    return new URL(source).origin;
  } catch {
    return null;
  }
}

// Browser-confirmed writes need a pending action made through the MCP tools
// and a click in a browser signed in as the same account.
// Writes go only through the app's api.publish / api.unpublish, and are never retried.
export function createConfirmRoutes({ auth, identity, profileIndex, pending, publicBaseUrl, logger = console, api = createApi(guardFetcher()) }) {
  const router = Router();
  const appName = (action) => auth.clientName?.(action?.binding?.clientId) || '';
  const outcome = (did, action, result) => logger.info(`Confirm ${action} for ${did}: ${result}`);

  router.get('/confirm/:id', async (req, res) => {
    const { id } = req.params;
    if (!validPendingId(id)) return note(res, 404, 'Link not found', GONE_MESSAGE);
    const session = auth.getBrowserSession(req);
    if (!session) return res.redirect(`/auth/login?return=/confirm/${id}`);
    const action = pending.peek(id);
    if (!action) return note(res, 404, 'Link not found', GONE_MESSAGE);
    if (action.did !== session.did) return page(res, 403, differentAccountPage(id));

    let current;
    try {
      current = await identity.readProfile(session.did);
    } catch {
      return note(res, 502, 'Could not check your profile', 'Your current profile could not be read. Nothing was changed. Try opening this link again.');
    }
    if ((current?.cid ?? null) !== action.expectedCid) return note(res, 409, 'Profile changed', STALE_MESSAGE);
    let source = current?.source ?? null;
    if (!source) {
      // No record yet: still name the server that would receive the write.
      try {
        source = (await identity.readTarget?.(session.did))?.source ?? null;
      } catch {
        return note(res, 502, 'Could not check your account', 'Your account server could not be reached. Nothing was changed. Try opening this link again.');
      }
    }
    return page(res, 200, confirmPage({
      id,
      action: action.action,
      handle: current?.handle ?? '',
      displayName: current?.displayName,
      did: session.did,
      pds: source ? originOf(source) : null,
      currentCid: current?.cid ?? null,
      candidate: action.candidate,
      current: current?.record ?? null,
      diff: action.action === 'publish' ? diffRecords(current?.record ?? null, action.candidate) : [],
      expiresAt: action.expiresAt,
      clientName: appName(action),
    }));
  });

  router.post('/confirm/:id', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
    const { id } = req.params;
    const back = { backTo: validPendingId(id) ? id : undefined };
    if (!isSameOrigin(req, publicBaseUrl)) return note(res, 403, 'This didn’t come from the confirmation page', 'This request did not come from the confirmation page. Nothing was changed.', back);
    if (!back.backTo) return note(res, 404, 'Link not found', GONE_MESSAGE);
    const session = auth.getBrowserSession(req);
    if (!session) return page(res, 401, loginLinkPage(`/confirm/${id}`));
    const decision = req.body?.decision;
    if (decision !== 'confirm' && decision !== 'cancel') return note(res, 400, 'Choose an action', 'Choose Publish profile, Remove profile or Cancel. Nothing was changed.', back);
    const waiting = pending.peek(id);
    if (!waiting) return note(res, 404, 'Link not found', GONE_MESSAGE);
    if (waiting.did !== session.did) return page(res, 403, differentAccountPage(id));
    const { did } = waiting;
    if (decision === 'cancel') {
      if (!pending.take(id)) return note(res, 404, 'Link not found', GONE_MESSAGE);
      outcome(did, waiting.action, 'cancelled');
      return note(res, 200, 'Cancelled', 'Nothing was changed.', { notTold: appName(waiting) });
    }

    let current;
    try {
      current = await identity.readProfile(did);
    } catch {
      if (!pending.take(id)) return note(res, 404, 'Link not found', GONE_MESSAGE);
      outcome(did, waiting.action, 'refused: current profile unreadable');
      return note(res, 502, 'Nothing was changed', 'Your current profile could not be read, so nothing was written. Ask your agent to prepare the update again.');
    }
    if ((current?.cid ?? null) !== waiting.expectedCid) {
      if (!pending.take(id)) return note(res, 404, 'Link not found', GONE_MESSAGE);
      outcome(did, waiting.action, 'refused: profile changed');
      return note(res, 409, 'Profile changed', STALE_MESSAGE);
    }
    const oauthSession = await auth.restoreSession(did);
    if (!oauthSession) {
      if (!pending.peek(id)) return note(res, 404, 'Link not found', GONE_MESSAGE);
      outcome(did, waiting.action, 'refused: no account session');
      return page(res, 401, loginLinkPage(`/confirm/${id}`, { expired: true }));
    }
    // Consume only after the preflight, so a sign-out or another click during
    // those reads can still cancel the write.
    const action = pending.take(id);
    if (!action) return note(res, 404, 'Link not found', GONE_MESSAGE);
    if (oauthSession.sub !== did) {
      outcome(did, action.action, 'refused: session is for another account');
      return note(res, 403, 'Nothing was changed', 'The stored connection does not belong to this account, so nothing was written. Sign in through your agent again.');
    }

    try {
      if (action.action === 'publish') await api.publish(oauthSession, action.candidate, action.expectedCid);
      else await api.unpublish(oauthSession, action.expectedCid);
    } catch (err) {
      if (err instanceof ProfileError && err.message.startsWith('This profile changed elsewhere')) {
        outcome(did, action.action, 'write refused: profile changed');
        return note(res, 409, 'Profile changed', STALE_MESSAGE);
      }
      if (err instanceof ProfileError && err.mustReload) {
        outcome(did, action.action, 'write failed or uncertain');
        return note(res, 502, 'Check your profile before trying again', `${err.message} Check your profile before trying again.`, { profileDid: did, notTold: appName(action) });
      }
      outcome(did, action.action, 'refused before writing');
      return note(res, 400, 'Nothing was changed', err instanceof Error ? err.message : 'The change was refused.');
    }

    let readBack;
    try {
      readBack = await identity.readProfile(did);
    } catch {
      outcome(did, action.action, 'written, read-back failed');
      return note(res, 502, 'Check your profile', 'The change was sent, but your profile could not be read back to confirm it. Check your profile before trying again.', { profileDid: did, notTold: appName(action) });
    }
    if (readBack) profileIndex.upsert({ did, handle: readBack.handle, record: readBack.record, cid: readBack.cid });
    else profileIndex.remove(did);

    if (action.action === 'publish') {
      if (readBack && recordsEqual(readBack.record, action.candidate)) {
        outcome(did, 'publish', 'confirmed');
        return note(res, 200, 'Profile published', 'Your profile is published and was read back from your account to confirm it.', { profileDid: did, profileHandle: readBack?.handle, notTold: appName(action) });
      }
      outcome(did, 'publish', 'read-back does not match');
      return note(res, 502, 'Check your profile', 'The saved profile does not match what was prepared. Check your profile before trying again.', { profileDid: did, profileHandle: readBack?.handle, notTold: appName(action) });
    }
    if (!readBack) {
      outcome(did, 'unpublish', 'confirmed');
      return note(res, 200, 'Profile removed', 'Your published profile was removed, and your account no longer has it.', { notTold: appName(action) });
    }
    outcome(did, 'unpublish', 'record still present');
    return note(res, 502, 'Check your profile', 'The profile still appears in your account after removal. Check your profile before trying again.', { profileDid: did, profileHandle: readBack?.handle, notTold: appName(action) });
  });

  return router;
}
