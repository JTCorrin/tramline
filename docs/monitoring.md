# Logs, metrics and alerts

## Logs

Each deployment in the **Deployments** tab has its own logs, from the build to what the service prints as it runs. They stream live. Sealed values and anything that looks like a secret are masked.

## Metrics

A service's **Metrics** tab shows its CPU and memory over time. Click a node on **Nodes** for the machine's own.

## Traffic

The **Traffic** tab shows requests to a service's public domains, and connections to its TCP proxy: when, from where, what was asked for, and the answer. Only an organization's owners and admins can see it, because it holds visitors' addresses. Entries are kept for 14 days unless you [change that](configuration.md#alerts-and-access-logs), and `TRAMLINE_ANONYMIZE_IPS=true` stores addresses without their last part.

## Alerts

Tramline watches for these by itself:

| Alert                 | When                                                                              |
| --------------------- | --------------------------------------------------------------------------------- |
| Node offline          | It hasn't reported for 2 minutes                                                  |
| Node disk or memory   | Over 90% full                                                                     |
| Service memory        | Over 90% of its limit                                                             |
| Blocked connections   | A service tried to reach somewhere it isn't allowed to                            |
| Many refused requests | One visitor got 50 or more 401, 403 or 404 answers in 10 minutes                  |
| Scanner               | A visitor is probing for known weak spots                                         |
| New network           | A database was reached through its TCP proxy from a network it hasn't seen before |

They show on **Nodes** and on the service they're about. To get them in Slack or Discord, set `TRAMLINE_ALERT_WEBHOOK_URL` to an incoming webhook. Each is posted when it starts and when it's over.

## Audit log

**Settings → Audit log** lists every change made through Tramline in the last 90 days, by whom, and through which API token if one was used.
