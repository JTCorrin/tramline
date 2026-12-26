# Run a mail server

The **Mail server** template gives you email at your own domain: [docker-mailserver](https://docker-mailserver.github.io/docker-mailserver/v18.1/) (Postfix, Dovecot and the Rspamd spam filter), with Roundcube webmail. It works with any mail app.

The **Run a mail server** [guide](guides.md) puts the steps below on your canvas and ticks off the ones it can check.

## What you need

- **An install admin's account**, because it opens ports to the internet.
- **A domain** whose DNS you manage.
- **A machine with its own public IPv4 address** that won't change, such as a small VPS with 2 GB of memory. Mail servers judge each other by address, so a home connection rarely works on its own. To keep your mail at home, put a [small public machine in front](#run-it-at-home).
- **A way to send mail out**: see the next section first, as it decides which provider to use.

## Sending

Mail servers deliver to each other on port 25, and most providers block outgoing connections to it to stop spam. Receiving isn't affected.

| Provider            | Outgoing ports it blocks                                                      | Lifting it                                                             |
| ------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Hetzner Cloud       | [25 and 465](https://docs.hetzner.com/cloud/servers/faq/)                     | Ask, after your first month and paid invoice                           |
| Vultr               | [25](adapters/vultr.md)                                                       | Ask their support                                                      |
| Linode              | [25, 465 and 587](adapters/linode.md), on some accounts                       | Ask their support                                                      |
| Amazon Web Services | [25](adapters/aws.md)                                                         | Ask AWS                                                                |
| Google Cloud        | [25](adapters/gcp.md), in most projects                                       | No: use a relay                                                        |
| Microsoft Azure     | [25](adapters/azure.md), except on enterprise subscriptions                   | No: use a relay                                                        |
| DigitalOcean        | [25, 465 and 587](https://docs.digitalocean.com/support/why-is-smtp-blocked/) | They don't offer to. Use a relay that takes another port, such as 2525 |

With any other provider, ask before you start.

**A relay** is a mail service that delivers for you. Enter its server, port, username and password when you add the template, or later as `RELAY_HOST` (such as `smtp.relay.example:587`), `RELAY_USER` and `RELAY_PASSWORD` on the `mail` service (or on `mail-out`, if it runs [at home](#run-it-at-home)). Mail you receive still comes straight to you. Don't pick port 465 for the relay: the connection has to start plain and then switch to TLS.

If port 25 is blocked and there's no relay, the `mail` service's log says so when it starts.

## Set it up

1. On a project's canvas, choose **Template… → Mail server**. Pick the machine under **Run on**, and enter the server's name (such as `mail.example.com`) and your first email address.
2. Copy the password it shows. You won't see it again.
3. Where you manage your DNS, add an `A` record for `mail.example.com` with the machine's address. Don't add an `AAAA` record. At Cloudflare, choose **DNS only**, since its proxy doesn't carry mail.
4. Open the `mail` service, then **Settings → Networking → Custom domains**. Add the `TXT` record it shows, then click **Check now**.
5. On **Nodes**, make sure the machine is an **edge node**. That opens port 80, which Let's Encrypt has to reach before it gives the server a certificate.
6. **Deploy.** The server waits for its certificate, then starts.
7. Open the `mail` service's log and add the DNS records it lists: `MX`, and `TXT` records for SPF, DKIM and DMARC. If you use a relay, add what its docs say to the SPF record.
8. At the machine's provider, set the address's **reverse DNS** (PTR) to `mail.example.com`. With a relay you can skip this.
9. Open the `webmail` service's address and sign in with your email address and password. Send a message to an address elsewhere, and reply to it from there.

## Run it at home

The server, and everyone's mail, can be on a machine at home while a small VPS is its public address. People and other mail servers connect to the VPS, which passes everything on over Tramline's encrypted link. Mail you send goes out from the VPS too. Your home address isn't in your DNS, and your router needs no open ports.

1. Add both machines to Tramline. See [Nodes](nodes.md).
2. When you add the template, choose the machine at home under **Run on**, and the VPS under **Ports open on**.
3. Follow the steps above, with the VPS as the machine for the `A` record, the edge node, the reverse DNS and outgoing port 25.

This adds a third service, `mail-out`, which runs on the VPS and sends your mail.

- **What's on the VPS:** no mailboxes, and no private key for your certificate. What you send waits there until the other server takes it, usually for seconds. Mail between servers isn't encrypted end to end, so whoever controls the VPS could read what passes through.
- **Who can use it:** only your mail server, with a password made for it. It has no public port.
- **Its log** says so if the provider blocks port 25. To use a relay, set `RELAY_HOST`, `RELAY_USER` and `RELAY_PASSWORD` on `mail-out`, not on `mail`.
- **Spam filtering works as usual:** the VPS tells your server each sender's real address.
- **A warning you can ignore:** the `mail` service's log says port 12525 is an open relay. That's the image's general warning about that port. Here nobody can send through it to other servers, whatever address they claim to have.
- **If your home goes offline,** other servers keep trying for a few days, so mail arrives late rather than never.

The VPS needs little memory, but about 2 GB of free disk, as `mail-out` uses the mail server's image. Choose this when you add the template: moving the ports of a mail server you already have doesn't set up the rest.

## Mail apps

|                 | Server             | Port                      | Security |
| --------------- | ------------------ | ------------------------- | -------- |
| Incoming (IMAP) | `mail.example.com` | 993                       | SSL/TLS  |
| Outgoing (SMTP) | `mail.example.com` | 465, or 587 with STARTTLS | SSL/TLS  |

The username is the whole email address.

## Mailboxes and aliases

Open the `mail` service, then **Mailboxes**. Anyone in the organization can make changes there. They're staged like any others, and take effect when you **deploy**.

- **Add a mailbox:** enter the address, and a password if you want to choose one. Otherwise one is generated, and shown once for you to pass on.
- **Reset a password:** for someone who forgot theirs. The old one stops working on the next deploy.
- **Remove a mailbox:** its mail stays on the volume, so adding the same address again brings it back.
- **Aliases:** addresses without a mailbox, like `info@example.com`, whose mail goes to one or more people. `postmaster@` and `abuse@` go to the first mailbox unless you make aliases for them.
- **Another domain:** add a mailbox at it and deploy. The log then lists the DNS records that domain needs.

People can't change their own password yet: reset it for them.

Everything else about the server is left at docker-mailserver's defaults, and has no page here. Underneath, each mailbox is a sealed variable: `MAILBOX_ANN` holds an address, a space and a password. Aliases are in `MAIL_ALIASES`. So you can also change them in **Variables**, or through the API with `GET` and `PATCH /services/:id/mail`.

People set up auto-replies and filters themselves, in the webmail under **Settings**.

## Look after it

- **Back up the `mail` service's volume.** It holds everyone's mail and the keys that sign it. Turn on [backups](backups.md) with a schedule. Webmail's volume only has address books and preferences.
- **Expect a few seconds away** on each deploy, as only one container can hold the ports. Other servers try again, so no mail is lost.
- **Moving it** to another machine changes its address: update the `A` record and the reverse DNS.
- **Certificates** renew by themselves. The server picks up the new one without a restart.

## Limits

- **Guessed passwords** are slowed down, not blocked: a block needs control of the machine's firewall, which Tramline doesn't give to containers. Use long passwords.
- **No virus scanner.** Rspamd filters spam, but attachments aren't scanned.
- **IPv4 only**, like all [public ports](public-ports.md).
