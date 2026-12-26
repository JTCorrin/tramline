# Guides on the canvas

A guide is a short list of steps that sits on your canvas while you do something, such as setting up backups or adding a machine. It shows one step at a time, and most steps tick themselves off once Tramline sees they're done.

## Add one

Right-click the canvas and choose **Guide…**, or press <kbd>⌘K</kbd> (<kbd>Ctrl</kbd> <kbd>K</kbd> on Windows and Linux) and type what you want to do. Tramline suggests guides that fit your project. You can also pick a topic or search, which finds pages of these docs too.

Some pages here have a **Put on my canvas** button, which does the same.

| Guide                             | Helps you                                                 |
| --------------------------------- | --------------------------------------------------------- |
| Deploy an app from GitHub         | Build your repository, and deploy again on every push     |
| Add a database and connect it     | Give an app its database's address without copying it     |
| Set up backups and test a restore | Back up on a schedule, and prove a backup can be restored |
| Use your own domain               | Serve an app at your own name over HTTPS                  |
| Run a mail server                 | Get email working at your own domain                      |

### On the Nodes canvas

Install admins can put guides on the **Nodes** canvas too, in the same ways. **+ Add** there also has **Guide…**, and the form that connects a provider has **Guide me on the canvas**.

| Guide                                   | Helps you                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Add a machine on Hetzner, AWS, Proxmox… | Connect a [provider](nodes.md#add-machines), from its token to a machine that's online. There's one for each |
| Add a machine you already have          | Join a server at home, or a VPS from any provider                                                            |
| Give Tramline a public address          | Let machines in a cloud reach Tramline at home                                                               |
| Add and remove machines automatically   | Set up a [node pool](pools.md)                                                                               |
| Move everything off a machine           | Empty a machine to restart, replace or remove it                                                             |

If you search for one of these in a project, picking it takes you to **Nodes**.

## Follow it

- **The step's button** opens the right place. The guide moves so that you can see it next to the panel.
- **Code in a step** is copied when you click it.
- **Skip** passes a step you don't need. A few steps can't be checked by Tramline, so you tick those with **Mark as done**.
- **If you have several services** (or machines), choose which one the guide is about at the top.
- **Drag it** by its title. **Remove** it with the cross; nothing you did is undone.

A guide never changes or deploys anything by itself, and it doesn't count as a change to deploy. It belongs to one environment, and everyone in the project sees the same one. Those on the Nodes canvas belong to the install, and all its admins see them.
