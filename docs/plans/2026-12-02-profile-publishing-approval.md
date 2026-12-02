---
shaping: true
---

# Approve profile updates in OpenCode

Decision, 2 December 2026: Ask the person to approve each public profile update in OpenCode. Use the browser for the initial sign-in and publishing grant. After that, the person should be able to review and publish an update without leaving OpenCode.

## Expected flow

- The signed-in connection identifies the profile. Show its public handle and the exact changes, with any validation errors resolved before asking for approval.
- An explicit **publish** in OpenCode approves that reviewed update. The server checks the account and the revision the person reviewed. If the profile has changed in the meantime, show a fresh diff and ask again.
- After a successful write, return the public profile link. Drafting and revising a candidate do not write the profile.

## Approval boundary

Browser confirmation independently verifies the person's approval. Approving an update in OpenCode delegates publishing to that connection. The sign-in page asks the person to grant that permission explicitly. OpenCode shows the diff and asks for approval; the server checks the connection's grant and accepts only the exact draft prepared by that connection.

`profile_revoke_publishing` removes the grant while keeping the connection signed in. First publication and removal use browser confirmation. Separate project pages have their own ownership question.
