import { CERTIFICATE_DIR, type TemplateInput } from '@tramline/contracts';

/** Where the script goes; a service that has it is a mail server Tramline can manage. */
export const MAIL_SCRIPT = '/etc/tramline/mail.sh';
const SEND_SCRIPT = '/etc/tramline/mail-send.sh';

const MAIL_IMAGE =
	'mailserver/docker-mailserver:18.1.0@sha256:7de73eb60ef8a13cd84fa7f2bdfc3615ed4c51672fdb2da43204eb53ff31acd3';

/**
 * Before the mail server starts: puts everything it keeps on its one volume,
 * waits for its certificate, and writes the mailboxes and settings that come
 * from its variables. Safe to run at every start. What someone adds to those
 * files by hand stays, outside the block that's Tramline's.
 */
export const MAIL_START = `#!/bin/bash
set -euo pipefail
say() { echo "[tramline] $*"; }

# everything the server keeps is on the one volume
mkdir -p /data/mail /data/state /data/config/rspamd/override.d
link() { [ -L "$2" ] || rm -rf "\${2:?}"; ln -sfn "$1" "$2"; }
link /data/mail /var/mail
link /data/state /var/mail-state
link /data/config /tmp/docker-mailserver

# Tramline puts the certificate here once it has one, and again each time it's renewed
if [ ! -s "$SSL_CERT_PATH" ] || [ ! -s "$SSL_KEY_PATH" ]; then
  say "Waiting for the certificate for $OVERRIDE_HOSTNAME. It comes once that name points at this machine and is added to this service as a custom domain."
  until [ -s "$SSL_CERT_PATH" ] && [ -s "$SSL_KEY_PATH" ]; do sleep 2; done
fi

# a block of a config file that's written again at every start; the rest of the file is left alone
block() {
  touch "$1"
  sed -i '/^# tramline: from the variables$/,/^# tramline: end$/d' "$1"
  { echo '# tramline: from the variables'; cat; echo '# tramline: end'; } >> "$1"
}

declare -A domains=()
accounts='' first=''
for name in $(compgen -v MAILBOX | LC_ALL=C sort -V); do
  read -r address password <<< "\${!name}" || true
  address=\${address,,}
  if [[ ! $address =~ ^[a-z0-9._-]+@([a-z0-9-]+\\.)+[a-z0-9-]+$ ]] || [ -z "$password" ]; then
    say "$name should be an address, a space and a password, such as: ann@example.com a-long-password. Skipping it."
    continue
  fi
  accounts+="$address|$(doveadm pw -s SHA512-CRYPT -u "$address" -p "$password")"$'\\n'
  domains[\${address#*@}]=1
  first=\${first:-$address}
  unset "$name"
done
unset FIRST_PASSWORD
[ -n "$first" ] || { say 'There are no mailboxes. Set MAILBOX_1 to an address, a space and a password.'; exit 1; }
printf %s "$accounts" | block /data/config/postfix-accounts.cf
chmod 600 /data/config/postfix-accounts.cf

declare -A sent_to=()
for pair in \${MAIL_ALIASES//,/ }; do
  [[ $pair == ?*=?* ]] || continue
  from=\${pair%%=*}; from=\${from,,}
  # the same alias more than once goes to everyone it names
  sent_to[$from]+="\${sent_to[$from]:+,}\${pair#*=}"
done
aliases=''
for from in "\${!sent_to[@]}"; do aliases+="$from \${sent_to[$from]}"$'\\n'; done
# every mail domain has to take mail for these two
for domain in "\${!domains[@]}"; do
  for name in postmaster abuse; do
    grep -qiE "^$name@$domain[| ]" <<< "$accounts$aliases" || aliases+="$name@$domain $first"$'\\n'
  done
done
printf %s "$aliases" | block /data/config/postfix-virtual.cf

# the spam filter's admin page is only for this container
echo 'bind_socket = "127.0.0.1:11334";' > /data/config/rspamd/override.d/worker-controller.inc

# auto-replies and forwarding filters hand mail over through Postfix's drop folder. The helper for
# that normally gets its group from a set-group-ID bit, which containers here don't honour.
echo 'mail_access_groups = postdrop' | block /data/config/dovecot.cf

# slows down guessing passwords, on top of Dovecot's own delays
limits='smtpd_client_auth_rate_limit = 30'

returned=''
# its ports open on another machine, which says who each client is on ports of their own. Postfix
# believes that from anyone who can connect there, so no address may send mail on without signing in
if [ -n "\${MAIL_FORWARDED:-}" ]; then
  export PROXY_PROTOCOL_FIREWALL=0
  PROXY_PROTOCOL_TRUSTED_NETWORKS=$(ip -4 -o addr show scope global | awk '{ print $4 }' | paste -sd, -)
  export PROXY_PROTOCOL_TRUSTED_NETWORKS
  limits+=$'\\nmynetworks ='
  # what the sending service there couldn't deliver comes back on a private port, past the spam
  # filter: it only takes such notices (they have no sender), and only for the mailboxes here
  returned=$(cat <<'RETURNED'
cat >> /etc/postfix/master.cf <<'SERVICE'
2526 inet n - n - - smtpd
  -o syslog_name=postfix/returned
  -o smtpd_milters=
  -o smtpd_sasl_auth_enable=no
  -o smtpd_client_restrictions=
  -o smtpd_helo_restrictions=
  -o { smtpd_sender_restrictions = check_sender_access inline:{ { <> = OK } }, reject }
  -o smtpd_relay_restrictions=reject_unauth_destination
  -o smtpd_recipient_restrictions=reject_unauth_destination
SERVICE
RETURNED
  )
fi
echo "$limits" | block /data/config/postfix-main.cf

# mail to other servers: straight to them, or through a relay
if [ -n "\${RELAY_HOST:-}" ]; then
  [[ $RELAY_HOST == *:* ]] || RELAY_HOST+=:587
  export DEFAULT_RELAY_HOST="[\${RELAY_HOST%:*}]:\${RELAY_HOST##*:}"
  # our own sending service is the machine the mail name points at, which SPF allows already
  if [ -z "\${MAIL_FORWARDED:-}" ] || [ -n "\${SEND_THROUGH:-}" ]; then export MAIL_RELAYED=1; fi
else
  ( timeout 15 bash -c 'exec 3<>/dev/tcp/aspmx.l.google.com/25' 2>/dev/null ||
    say "This machine can't reach other mail servers on port 25, so mail you send won't arrive. Ask its provider to open it, or set RELAY_HOST." ) &
fi
unset RELAY_HOST
[ -n "\${RELAY_USER:-}" ] || unset RELAY_USER RELAY_PASSWORD

# the signing keys need the server's settings, which exist by the time this file runs
[ -s /data/config/user-patches.sh ] || echo '#!/bin/bash' > /data/config/user-patches.sh
block /data/config/user-patches.sh <<PATCH
$returned
bash /etc/tramline/mail-dns.sh \${!domains[*]}
PATCH

export POSTMASTER_ADDRESS=$first
exec supervisord -c /etc/supervisor/supervisord.conf
`;

/**
 * On the public machine in front of a mail server elsewhere: sends its mail out
 * from there. Only the mail server can sign in, and mail is only kept while it
 * waits. What can't be delivered goes back to the mail server, which tells the
 * person who wrote it.
 */
export const MAIL_SEND = `#!/bin/bash
set -euo pipefail
say() { echo "[tramline] $*"; }
cd /etc/postfix

# the mail server signs in over TLS, on the private network: any certificate does
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$MAIL_HOSTNAME" -keyout send.key -out send.crt 2>/dev/null
mkdir -p sasl
printf 'pwcheck_method: auxprop\\nauxprop_plugin: sasldb\\nmech_list: PLAIN\\n' > sasl/smtpd.conf
rm -f /etc/sasldb2
printf %s "$SEND_PASSWORD" | saslpasswd2 -p -c -u "$MAIL_HOSTNAME" "$SEND_USER"
chown postfix /etc/sasldb2
chmod 600 /etc/sasldb2 send.key

# straight to each recipient's mail server, or through a relay
next='' auth=no
: > relay-password
chmod 600 relay-password
if [ -n "\${RELAY_HOST:-}" ]; then
  [[ $RELAY_HOST == *:* ]] || RELAY_HOST+=:587
  next="[\${RELAY_HOST%:*}]:\${RELAY_HOST##*:}"
  if [ -n "\${RELAY_USER:-}" ]; then
    echo "$next $RELAY_USER:\${RELAY_PASSWORD:-}" > relay-password
    auth=yes
  fi
else
  ( timeout 15 bash -c 'exec 3<>/dev/tcp/aspmx.l.google.com/25' 2>/dev/null ||
    say "This machine can't reach other mail servers on port 25, so mail you send won't arrive. Ask its provider to open it, or set RELAY_HOST here." ) &
fi

mkdir -p /data/queue
cat > main.cf <<CONFIG
compatibility_level = 3.6
# to other servers it's the mail server; to that one it has another name, or that would see a loop
myhostname = send.$MAIL_HOSTNAME
myorigin = $MAIL_HOSTNAME
smtp_helo_name = $MAIL_HOSTNAME
queue_directory = /data/queue
maillog_file = /dev/stdout
inet_protocols = ipv4
mydestination =
mynetworks =
alias_maps =
alias_database =
message_size_limit = 0
mailbox_size_limit = 0
smtpd_tls_security_level = encrypt
smtpd_tls_cert_file = /etc/postfix/send.crt
smtpd_tls_key_file = /etc/postfix/send.key
smtpd_sasl_auth_enable = yes
cyrus_sasl_config_path = /etc/postfix/sasl
smtpd_sasl_local_domain = $MAIL_HOSTNAME
smtpd_relay_restrictions = permit_sasl_authenticated, reject
smtpd_recipient_restrictions = permit_sasl_authenticated, reject
smtp_tls_security_level = may
smtp_tls_CAfile = /etc/ssl/certs/ca-certificates.crt
# only what this service writes itself goes there: that a message couldn't be delivered
relayhost = [$MAIL_SERVER]:2526
CONFIG
tls=may
[ "$auth" = no ] || tls=encrypt
cat > master.cf <<CONFIG
2525      inet  n - n - - smtpd -o content_filter=out:$next
out       unix  - - n - - smtp -o smtp_sasl_auth_enable=$auth -o smtp_sasl_password_maps=texthash:/etc/postfix/relay-password -o smtp_sasl_security_options=noanonymous -o smtp_tls_security_level=$tls
smtp      unix  - - n - - smtp
cleanup   unix  n - n - 0 cleanup
qmgr      unix  n - n 300 1 qmgr
tlsmgr    unix  - - n 1000? 1 tlsmgr
rewrite   unix  - - n - - trivial-rewrite
bounce    unix  - - n - 0 bounce
defer     unix  - - n - 0 bounce
trace     unix  - - n - 0 bounce
verify    unix  - - n - 1 verify
flush     unix  n - n 1000? 0 flush
proxymap  unix  - - n - - proxymap
error     unix  - - n - - error
retry     unix  - - n - - error
discard   unix  - - n - - discard
anvil     unix  - - n - 1 anvil
scache    unix  - - n - 1 scache
showq     unix  n - n - - showq
postlog   unix-dgram n - n - 1 postlogd
CONFIG
unset SEND_PASSWORD RELAY_PASSWORD
exec postfix start-fg
`;

/** Runs once the server's settings exist: signing keys, and the DNS records to add. */
export const MAIL_DNS = `#!/bin/bash
# Makes each domain's signing key once, and says which DNS records the domain needs.
keys=/tmp/docker-mailserver/rspamd/dkim
for domain in "$@"; do
  # it ends by reloading the spam filter, which isn't running yet
  [ -s "$keys/$domain-mail.private" ] || setup config dkim domain "$domain" > /tmp/dkim.log 2>&1 || true
  if [ ! -s "$keys/$domain-mail.public.dns.txt" ]; then
    echo "[tramline] Making the signing key for $domain failed:"; cat /tmp/dkim.log
    continue
  fi
  cat <<RECORDS
[tramline] DNS records for $domain:
[tramline]   MX   $domain  ->  10 $OVERRIDE_HOSTNAME
[tramline]   TXT  $domain  ->  v=spf1 mx ~all
[tramline]   TXT  mail._domainkey.$domain  ->  $(cat "$keys/$domain-mail.public.dns.txt")
[tramline]   TXT  _dmarc.$domain  ->  v=DMARC1; p=quarantine; rua=mailto:postmaster@$domain
RECORDS
  [ -z "\${MAIL_RELAYED:-}" ] || echo "[tramline]   Your mail goes out through a relay: add what its docs say to the v=spf1 record, before ~all."
done
`;

export const WEBMAIL_CONFIG = `<?php
// Webmail reaches the mail server over the private network, by a name its certificate isn't for, so
// it's checked against the name it is for.
$tls = ['ssl' => ['verify_peer' => true, 'verify_peer_name' => true, 'peer_name' => getenv('MAIL_HOSTNAME')]];
$config['imap_conn_options'] = $tls;
$config['smtp_conn_options'] = $tls;
$config['managesieve_conn_options'] = $tls;
$config['managesieve_host'] = 'tls://' . getenv('MAIL_SERVER') . ':4190';
$config['managesieve_vacation'] = 1;
$config['session_lifetime'] = 60;
// Tramline serves it over HTTPS, and passes it on as HTTP
$config['use_https'] = true;
`;

const anyone = ['0.0.0.0/0'];
const open = (port: number) => ({ port, target: port, allow: anyone });
/** The same port opened on another machine, which says who each client is on `target`. */
const behind = (port: number, target: number) => ({
	port,
	target,
	allow: anyone,
	proxyProtocol: true
});

export const mail: TemplateInput = {
	id: 'mail',
	version: 2,
	name: 'Mail server',
	tagline: 'Email for your own domain, with webmail',
	description:
		'docker-mailserver (Postfix, Dovecot and the Rspamd spam filter) with Roundcube webmail. People send and read mail in a browser or any mail app. It opens ports on the machine you choose, so pick one with a public IPv4 address that’s allowed to send on port 25, or send through a relay. It can also run at home, with its ports open on a small public server that sends its mail too. Add mailboxes and aliases in its Mailboxes tab.',
	icon: 'mail',
	tags: ['email', 'webmail'],
	docsUrl: 'https://docker-mailserver.github.io/docker-mailserver/v18.1/',
	questions: [
		{
			key: 'MAIL_HOSTNAME',
			label: 'Mail server’s name',
			description:
				'A name for the machine, which mail apps and other mail servers connect to. You point it at the machine’s address afterwards.',
			placeholder: 'mail.example.com',
			required: true
		},
		{
			key: 'FIRST_MAILBOX',
			label: 'First email address',
			description: 'Its password is generated. It also gets mail for postmaster@ and abuse@.',
			placeholder: 'you@example.com',
			required: true
		},
		{
			key: 'RELAY_HOST',
			label: 'Relay to send through',
			description:
				'If the provider of the machine with the public address blocks outgoing port 25: a mail relay’s server and port. Leave it empty to deliver mail directly.',
			placeholder: 'smtp.relay.example:587'
		},
		{ key: 'RELAY_USER', label: 'Relay username' },
		{ key: 'RELAY_PASSWORD', label: 'Relay password', secret: true }
	],
	// its images, unpacked (measured from the registry, compressed, times about three and a half)
	diskGb: 2,
	services: [
		{
			key: 'mail',
			name: 'mail',
			icon: 'mail',
			image: MAIL_IMAGE,
			domain: { question: 'MAIL_HOSTNAME', certificate: true },
			config: {
				deploy: {
					startCommand: `exec bash ${MAIL_SCRIPT}`,
					files: [
						{ path: MAIL_SCRIPT, content: MAIL_START },
						{ path: '/etc/tramline/mail-dns.sh', content: MAIL_DNS }
					],
					restartPolicy: 'always',
					memoryRequestMb: 768,
					cpuRequest: 0.25
				},
				// receiving mail, sending it (with TLS from the start, or after), and reading it
				networking: { publicPorts: [open(25), open(465), open(587), open(993)] },
				volume: { mountPath: '/data' }
			},
			variables: {
				OVERRIDE_HOSTNAME: '${{ answers.MAIL_HOSTNAME }}',
				MAILBOX_1: '${{ answers.FIRST_MAILBOX }} ${{ FIRST_PASSWORD }}',
				FIRST_PASSWORD: {
					generate: 'secret',
					length: 24,
					revealOnce: true,
					label: 'Password of your first mailbox'
				},
				MAIL_ALIASES: '',
				RELAY_HOST: '${{ answers.RELAY_HOST }}',
				RELAY_USER: '${{ answers.RELAY_USER }}',
				RELAY_PASSWORD: '${{ answers.RELAY_PASSWORD }}',
				SSL_TYPE: 'manual',
				SSL_CERT_PATH: `${CERTIFICATE_DIR}/tls.crt`,
				SSL_KEY_PATH: `${CERTIFICATE_DIR}/tls.key`,
				// people send as their own addresses only
				SPOOF_PROTECTION: '1',
				// for the auto-replies and filters in the webmail's settings
				ENABLE_MANAGESIEVE: '1'
			},
			// at home behind a public machine: ports that are told who each client is, and
			// mail sent out from there, by the service below
			forwarded: {
				networking: {
					publicPorts: [
						behind(25, 12525),
						behind(465, 10465),
						behind(587, 10587),
						behind(993, 10993)
					],
					// for what comes back undelivered; never a website, though the domain is its own
					port: 2526,
					privatePort: true
				},
				variables: {
					MAIL_FORWARDED: '1',
					RELAY_HOST: '${{ send.TRAMLINE_PRIVATE_DOMAIN }}:2525',
					RELAY_USER: '${{ send.SEND_USER }}',
					RELAY_PASSWORD: '${{ send.SEND_PASSWORD }}',
					// another relay it goes through from there, which the DNS records depend on
					SEND_THROUGH: '${{ send.RELAY_HOST }}'
				}
			},
			position: { x: 0, y: 0 }
		},
		{
			key: 'send',
			name: 'mail-out',
			icon: 'send',
			front: true,
			// it has Postfix, and is what the mail server's own was tested with
			image: MAIL_IMAGE,
			config: {
				deploy: {
					startCommand: `exec bash ${SEND_SCRIPT}`,
					files: [{ path: SEND_SCRIPT, content: MAIL_SEND }],
					restartPolicy: 'always',
					memoryRequestMb: 64,
					cpuRequest: 0.05
				},
				networking: { port: 2525, privatePort: true },
				volume: { mountPath: '/data' }
			},
			variables: {
				MAIL_HOSTNAME: '${{ mail.OVERRIDE_HOSTNAME }}',
				MAIL_SERVER: '${{ mail.TRAMLINE_PRIVATE_DOMAIN }}',
				SEND_USER: 'mail',
				SEND_PASSWORD: { generate: 'secret', length: 40 },
				RELAY_HOST: '${{ answers.RELAY_HOST }}',
				RELAY_USER: '${{ answers.RELAY_USER }}',
				RELAY_PASSWORD: '${{ answers.RELAY_PASSWORD }}'
			},
			position: { x: 0, y: 200 }
		},
		{
			key: 'webmail',
			name: 'webmail',
			icon: 'mail',
			image:
				'roundcube/roundcubemail:1.7.7-apache-nonroot@sha256:08d62844402bcfe6f35346ce673e87d269302760d6a2c33cf16686f9e86b9bc6',
			config: {
				deploy: {
					files: [{ path: '/var/roundcube/config/tramline.php', content: WEBMAIL_CONFIG }],
					restartPolicy: 'always',
					memoryRequestMb: 128,
					cpuRequest: 0.1
				},
				networking: { port: 8000, publicDomain: true },
				volume: { mountPath: '/var/roundcube/db' }
			},
			variables: {
				MAIL_HOSTNAME: '${{ mail.OVERRIDE_HOSTNAME }}',
				MAIL_SERVER: '${{ mail.TRAMLINE_PRIVATE_DOMAIN }}',
				ROUNDCUBEMAIL_DEFAULT_HOST: 'ssl://${{ MAIL_SERVER }}',
				ROUNDCUBEMAIL_DEFAULT_PORT: '993',
				ROUNDCUBEMAIL_SMTP_SERVER: 'ssl://${{ MAIL_SERVER }}',
				ROUNDCUBEMAIL_SMTP_PORT: '465',
				ROUNDCUBEMAIL_PLUGINS: 'archive,zipdownload,managesieve',
				ROUNDCUBEMAIL_DES_KEY: { generate: 'secret', length: 24 }
			},
			position: { x: 320, y: 0 }
		}
	],
	notes: [
		'Next, put the guide “Run a mail server” on this canvas: it goes through the DNS records and checks what it can.',
		'The mail service waits until ${{ answers.MAIL_HOSTNAME }} is yours: open it, then Settings → Networking → Custom domains, for the DNS record to add. It starts once it has its certificate.',
		'Sign in to the webmail, or a mail app, with ${{ answers.FIRST_MAILBOX }} and the password shown above.',
		'Add people, reset passwords and make aliases in the mail service’s Mailboxes tab, then deploy.',
		'Back up the mail service’s volume: it holds everyone’s mail and the keys that sign it.'
	]
};
