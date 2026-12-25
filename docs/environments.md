# Environments and previews

An environment is a separate copy of a project's services, with its own variables, databases, domains and private network. Every project starts with `production`. Services in one environment can't reach another's.

## Add one

Open the environment menu above the canvas and choose **New environment**. Then choose what to start from:

- **A copy of another environment:** every service, with its config and variables. Databases get new credentials and start empty. Domains and volumes aren't copied.
- **Fresh:** every service, configured the same way. Variables aren't copied, but databases get credentials of their own.

It arrives staged, so you can change its variables before deploying anything.

## Pull request previews

Turn on **Pull request previews** in the environment menu, and choose the environment to copy. Each pull request into a branch it deploys then gets an environment of its own, `pr-<number>`:

- It builds the pull request's branch, with its own domains and empty databases.
- Pushing to the branch deploys it again. Closing the pull request deletes it.
- Pull requests from forks never get one, because a preview runs their code with a copy of your variables.

**A preview gets the copied environment's variables,** so copy one that doesn't hold production's secrets.

Previews need [GitHub connected](github.md).

## Save one as a template

**Save as template…** in the same menu keeps a whole environment as a [template](templates.md#your-own-templates) that anyone in your organization can add to another project. Secrets are left out, and made new on each install.
