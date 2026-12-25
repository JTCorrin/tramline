# People and accounts

## Organizations

Projects belong to an organization, and everyone in it can see and deploy them. Switch between organizations, or create another, from the menu at the top left.

| Role             | Can                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------- |
| **Member**       | Work on every project: add, configure, deploy and delete services                       |
| **Admin, owner** | Also invite people, set up backup storage and GitHub, and see traffic and the audit log |

**Install admin** is separate. It covers the whole install rather than one organization: machines, compute accounts, public access and updates. Whoever claims the install is the first, and can add others on **Nodes**, on the Tramline Control Plane node.

## Invite someone

Under **Settings → Invite people**, choose **Member** or **Admin**, create a link, and send it. It works once and expires after a week. Once the install has an admin, nobody can sign up without one, unless you set `TRAMLINE_SIGNUP=open`.

## Protect your account

Under **Settings → Your account's security**:

- **Two-factor authentication:** scan the code with an authenticator app, and save the backup codes. Each signs you in once if you lose the app.
- **Passkeys:** sign in with your fingerprint, face or a security key instead of a password. A passkey only works at the address it was made for, so add them after you've settled on where Tramline lives.

## API tokens

Under **Settings → API tokens**, make a token for a script or an [AI agent](agents.md). It acts as you, within the scopes you turn on:

| Scope    | Allows                                                                                 |
| -------- | -------------------------------------------------------------------------------------- |
| `read`   | Seeing projects, services, deployments and logs                                        |
| `write`  | Staging changes, without applying them                                                 |
| `deploy` | Applying changes, restoring, and deleting                                              |
| `admin`  | Working on the install's machines; only install admins can grant it, for up to 90 days |

A token is shown once. Send it as `Authorization: Bearer tl_…` to the API under `/api/v1`.
