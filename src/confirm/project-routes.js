import express, { Router } from 'express';
import { hasContributionScope, hasFundingScope, hasGuildScope, hasGuildTheoryScope, hasProjectScope, ProjectWriteError } from '../rules/api.js';
import { GUILD_THEORY_ACTIONS } from '../projects.js';
import { FUNDING_ACTIONS } from '../funding.js';
import { HANDOVER_ACTIONS } from '../handover.js';
import { PROJECT_FIELD_ACTIONS } from '../project-fields.js';
import { CONTRIBUTION_ACTIONS } from '../contributions.js';
import { GUILD_ACTIONS, GUILD_REMOVALS } from '../guilds.js';
import { isSameOrigin } from '../auth/sameOrigin.js';
import { sendPage } from '../auth/mcpOauth.js';
import { validPendingId } from './pending.js';
import { differentAccountPage, GONE_MESSAGE } from './page.js';
import { projectConfirmPage, projectMessagePage, PROJECT_CONFIRM_CSP } from './project-page.js';
import { InvalidGuildRecord } from '../rules/guilds.js';

const UNCONFIRMED = 'The account server did not confirm the change. Reload the record before trying again.';

const actions = new Set(['project_publish', 'project_unpublish', 'theory_unpublish', 'theory_retry', ...FUNDING_ACTIONS, ...HANDOVER_ACTIONS, ...PROJECT_FIELD_ACTIONS, ...CONTRIBUTION_ACTIONS, ...GUILD_ACTIONS, ...GUILD_THEORY_ACTIONS]);
// A guild's record, its supports and its theories of change (itfti-website#178).
const forGuild = (action) => GUILD_ACTIONS.has(action) || GUILD_THEORY_ACTIONS.has(action);
const needsFunding = (action) => FUNDING_ACTIONS.has(action.action) || action.candidate?.fundingEntries?.length > 0
  || action.candidate?.leftBehind?.funding?.length > 0;
const page = (res, status, html) => sendPage(res.status(status), html, { csp: PROJECT_CONFIRM_CSP });
const message = (res, status, title, text, extra = {}) => page(res, status, projectMessagePage({ title, message: text, ...extra }));

export function createProjectConfirmRoutes({ auth, projects, funding, handover, projectFields, contributions, guilds, pending, store, publicBaseUrl, logger = console }) {
  const router = Router();
  const appName = (action) => auth.clientName?.(action?.binding?.clientId) || '';
  const restore = (did) => Promise.resolve().then(() => auth.restoreSession(did)).catch(() => null);
  const signIn = (res, id, withFunding = false, contribution = false, guild = false) => message(res, 401, 'Sign in again',
    guild ? 'Your guild needs a new approval. Sign in again, then review it.'
    : contribution ? 'Confirming your part needs a new approval. Sign in again, then review it.'
    : withFunding
      ? 'This change needs permission to write project and funding records. Sign in again, then review it.'
      : 'Projects need permission to write project and theory-of-change records. Sign in again, then review this change.',
    { retryUrl: `/auth/login?return=/confirm/${id}` });
  // A part needs only the contribution permission: a contributor may hold no projects.
  const permitted = async (session, action) => !!session && session.sub === action.did && (CONTRIBUTION_ACTIONS.has(action.action)
    ? await hasContributionScope(session)
    : GUILD_ACTIONS.has(action.action) ? await hasGuildScope(session)
    : GUILD_THEORY_ACTIONS.has(action.action) ? await hasGuildTheoryScope(session)
    : await hasProjectScope(session) && (!needsFunding(action) || await hasFundingScope(session)));
  const askSignIn = (res, id, action) => signIn(res, id, needsFunding(action), CONTRIBUTION_ACTIONS.has(action.action), forGuild(action.action));
  const handler = (action) => FUNDING_ACTIONS.has(action) ? funding : HANDOVER_ACTIONS.has(action) ? handover
    : PROJECT_FIELD_ACTIONS.has(action) ? projectFields
    : CONTRIBUTION_ACTIONS.has(action) ? contributions : GUILD_ACTIONS.has(action) ? guilds
    : GUILD_THEORY_ACTIONS.has(action) ? projects.guildTheory : projects;

  router.get('/confirm/:id', async (req, res, next) => {
    const action = pending.peek(req.params.id);
    if (!action || !actions.has(action.action)) return next();
    const { id } = req.params;
    const browser = auth.getBrowserSession(req);
    if (!browser) return res.redirect(`/auth/login?return=/confirm/${id}`);
    if (browser.did !== action.did) return page(res, 403, differentAccountPage(id));
    const session = await restore(action.did);
    if (!await permitted(session, action)) return askSignIn(res, id, action);
    try {
      await handler(action.action).assertCurrent(action.did, action.action, action.candidate, action.expectedCid);
      const account = await projects.account(action.did);
      return page(res, 200, projectConfirmPage({
        id, action: action.action, handle: account.handle, displayName: account.displayName, did: action.did, pds: null,
        currentCid: action.expectedCid, candidate: action.candidate,
        expiresAt: new Date(action.expiresAt).toISOString(), clientName: appName(action),
      }));
    } catch (error) {
      return message(res, error.code === 'InvalidSwap' ? 409 : 502, 'Could not prepare confirmation',
        error.code === 'InvalidSwap' ? error.message : 'Your account server could not be checked. Nothing was changed. Open this link again.');
    }
  });

  // The project router runs before the unchanged profile routes. A missing project
  // action falls through, so a used link is handled by the common expiry page.
  async function decide(req, res, next) {
    const { id } = req.params;
    const waiting = pending.peek(id);
    if (!waiting || !actions.has(waiting.action)) return next();
    const back = { backUrl: `/confirm/${id}` };
    if (!isSameOrigin(req, publicBaseUrl)) return message(res, 403, 'This didn’t come from the confirmation page', 'This request did not come from the confirmation page. Nothing was changed.', back);
    const browser = auth.getBrowserSession(req);
    if (!browser) return res.redirect(`/auth/login?return=/confirm/${id}`);
    if (browser.did !== waiting.did) return page(res, 403, differentAccountPage(id));
    const { decision, note = '' } = req.body ?? {};
    if (!['confirm', 'cancel', 'changes_requested'].includes(decision)) return message(res, 400, 'Choose an action', 'Approve, cancel or ask for changes.', back);
    if (typeof note !== 'string' || [...note].length > 1000) return message(res, 400, 'Note too long', 'Use at most 1,000 characters.', back);
    if (decision === 'changes_requested' && !note.trim()) return message(res, 400, 'Add a note', 'Tell your agent what you would like to change.', back);

    // Check permission before claiming. A scope upgrade may return to the same preview.
    let session;
    if (decision === 'confirm') {
      session = await restore(waiting.did);
      if (!await permitted(session, waiting)) return askSignIn(res, id, waiting);
    }
    if (!validPendingId(id)) return message(res, 404, 'Link not found', GONE_MESSAGE);
    const action = pending.claim(id);
    if (!action) return message(res, 404, 'Link not found', GONE_MESSAGE);
    const finish = async (result) => {
      pending.settle(id, result);
      if (store && await store.saveNow() !== true) logger.warn('Project confirmation outcome could not be persisted.');
    };
    if (decision !== 'confirm') {
      await finish(decision === 'cancel' ? { status: 'cancelled' } : { status: 'changes_requested', note });
      return message(res, 200, decision === 'cancel' ? 'Cancelled' : 'Changes requested',
        decision === 'cancel' ? 'Nothing was changed.' : 'Nothing was published. Your note is available to the connected app.',
        { note: decision === 'changes_requested' ? note : undefined, told: appName(action) });
    }
    try {
      // Persist the consumed approval before any external write can begin.
      if (store && await store.saveNow() !== true) throw new Error('Confirmation could not be saved.');
      const canWrite = () => pending.isClaimed(id);
      if (!canWrite()) throw new Error('This confirmation ended.');
      const removing = ['project_unpublish', 'theory_unpublish', 'funding_unpublish', 'contribution_unpublish', 'guild_theory_unpublish'].includes(action.action) || GUILD_REMOVALS.has(action.action);
      const result = removing
        ? await handler(action.action).remove(session, action.action, action.candidate, action.expectedCid, { canWrite })
        : await handler(action.action).publish(session, action.action, action.candidate, action.expectedCid, { canWrite });
      let retryUrl;
      if (result.retryCandidate && pending.isClaimed(id)) {
        const retry = pending.create({
          did: action.did, action: 'theory_retry', candidate: result.retryCandidate,
          expectedCid: result.projectCid, binding: action.binding,
        });
        retryUrl = `${publicBaseUrl}/confirm/${retry.id}`;
        result.retryPendingId = retry.id;
        result.retryConfirmUrl = retryUrl;
      }
      delete result.retryCandidate;
      delete result.projectCid;
      await finish(result);
      logger.info(`Confirm ${action.action} for ${action.did}: ${result.status}`);
      return message(res, result.status === 'partial' ? 502 : 200,
        result.status === 'partial' ? 'Change partly confirmed' : 'Change confirmed',
        result.message ?? 'Your account was read back to confirm the change.',
        { publicUrl: action.action === 'project_unpublish' ? undefined : result.publicUrl, retryUrl, startUrl: result.startUrl, told: appName(action) });
    } catch (error) {
      const stale = error.code === 'InvalidSwap';
      if (forGuild(action.action) && !stale) {
        const text = 'The change could not be confirmed. Check your guild before preparing another change.';
        const reason = error instanceof ProjectWriteError || error instanceof InvalidGuildRecord ? error.message : UNCONFIRMED;
        await finish({ status: 'cancelled', message: text });
        logger.info(`Confirm ${action.action} for ${action.did}: not confirmed (${reason})`);
        return message(res, 502, 'Check your guild', text, { told: appName(action) });
      }
      const text = stale ? 'This record changed elsewhere. Ask your agent to prepare it again. Nothing was overwritten.'
        : CONTRIBUTION_ACTIONS.has(action.action) ? 'The change could not be confirmed. Check your part before preparing another change.'
        : 'The change could not be confirmed. Check your project before preparing another change.';
      await finish({ status: 'cancelled', message: text });
      logger.info(`Confirm ${action.action} for ${action.did}: ${stale ? 'changed elsewhere' : 'not confirmed'}`);
      return message(res, stale ? 409 : 502, stale ? 'Changed elsewhere' : CONTRIBUTION_ACTIONS.has(action.action) ? 'Check your part' : 'Check your project', text, { told: appName(action) });
    }
  }
  const parseProjectForm = express.urlencoded({ extended: false, limit: '16kb' });
  router.post('/confirm/:id', (req, res, next) => {
    // Do not consume or enlarge profile forms. Their original 2 KB parser owns them.
    const waiting = pending.peek(req.params.id);
    if (!waiting || !actions.has(waiting.action)) return next();
    return parseProjectForm(req, res, (error) => error ? next(error) : decide(req, res, next).catch(next));
  });
  return router;
}
