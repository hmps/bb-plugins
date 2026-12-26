# Tailnet Messages

Send a message to a bb thread from anything on your tailnet: your own iOS app, a script,
a Mac shortcut, or the server of a web app.

```sh
curl https://<bb-machine>.<tailnet>.ts.net/api/v1/plugins/tailnet-messages/http/v1/messages \
  -H 'Content-Type: application/json' \
  -d '{"sender": "backup-script", "message": "The backup failed. Find the cause."}'
```

The host is the address where you open bb.

Each sender has a name. Set the thread for a name on the settings page of the plugin, or
with `bb tailnet-messages set <sender> --thread <thread-id>`. A name without a thread goes
to the default thread: `bb tailnet-messages set --default --thread <thread-id>`.

Messages go one way. The answer to a request says only that the thread has the message.

The [skill](skills/tailnet-messages/SKILL.md) tells an agent how to handle a message, and
how to add a prompt sheet to an iOS app.

## API

`POST /api/v1/plugins/tailnet-messages/http/v1/messages` with `Content-Type: application/json`.

| Field | |
| --- | --- |
| `sender` | Required. Lowercase letters, digits, and hyphens. |
| `message` | Required. |
| `files` | Optional. At most 10 of `{"name": "a.png", "type": "image/png", "base64": "…"}`. |
| `context` | Optional. Names with text, number, or true/false values, such as `{"commit": "abc1234"}`. |
| `id` | Optional. bb delivers one `id` from one sender once. |

The limit for the body is 20 MB.

| Status | Meaning |
| --- | --- |
| 200 | The thread has the message. |
| 400, 413, 415 | The request is not valid. |
| 403 | The request did not come from a sender on the tailnet. |
| 404 | The sender has no thread, and no default thread is set. |
| 502 | bb could not send to the thread. |

An error has the form `{"error": "…"}`. To send again after an error or a lost
connection, use the same `id`.

## Access

There is no key. The tailnet is the boundary. The route refuses these requests with 403:

- a request with an `Origin` header, which is each POST from a web page
- a request through the getbb.app tunnel
- a request without the user login that Tailscale Serve adds, so also Tailscale Funnel

Serve bb with `tailscale serve`. Do not use Funnel. A machine with a Tailscale tag has no
user login, so it cannot send. If you turn on **Require sign-in** in bb, bb refuses the
senders with 401, because they do not sign in.

## Develop

```sh
pnpm install && pnpm check
```
