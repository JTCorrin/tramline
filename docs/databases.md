# Databases

Right-click the canvas and choose **Database**: PostgreSQL, MySQL, Redis or MongoDB. Each comes with a volume for its data, a generated password, and the variables other services need to connect.

| Database   | Image         | Reference it as              |
| ---------- | ------------- | ---------------------------- |
| PostgreSQL | `postgres:17` | `${{Postgres.DATABASE_URL}}` |
| MySQL      | `mysql:8.4`   | `${{MySQL.MYSQL_URL}}`       |
| Redis      | `redis:7`     | `${{Redis.REDIS_URL}}`       |
| MongoDB    | `mongo:8`     | `${{MongoDB.MONGO_URL}}`     |

The name before the dot is the service's name on the canvas, so a Postgres you renamed `Orders` is `${{Orders.DATABASE_URL}}`. The host, port, user and password are variables of their own too, for apps that want them apart.

## Look inside

A PostgreSQL service has a **Data** tab, which lists its tables and shows their rows. It's read-only: every query runs in a read-only transaction with a 5 second limit, so browsing can't change or tie up your data.

## Connect from your computer

Databases are only reachable inside their environment. To reach PostgreSQL from outside, open **Settings → Networking**, turn on **TCP proxy**, list the addresses that may connect under **Allowed addresses**, and deploy. Connections must use TLS (`sslmode=require`). The proxy stays closed while the list is empty.

## Keep the data safe

- **Back it up.** [Backups](backups.md) need a bucket to go to, and none is set up on a new install.
- **A volume belongs to one node.** A service with a volume always runs where its data is. To move it, use [Move services](moving-services.md).
- **Changing the major version** of a database's image, say from `postgres:17` to `postgres:18`, usually means its old data files can't be read. Dump the data and load it into a new database instead.
- **Each environment has its own.** A new environment's databases start empty, with new passwords.
