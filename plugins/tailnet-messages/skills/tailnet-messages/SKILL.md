---
name: tailnet-messages
description: >
  Handle a message that starts with "Message from" and names this skill. An iOS app
  sends such a message when the user writes a prompt in it: make the change, build the
  app, and install it on the phone. Also use this skill to add the prompt sheet to an iOS
  app, to send a message to a thread from a script on the tailnet, or to set which
  thread gets the messages of a sender.
---

# Tailnet Messages

A sender on the user's tailnet sent the message over HTTP. The first line names the
sender. The message can have context values and files. Nothing goes back to the sender.
Your reply in this thread is the only answer.

## Handle a prompt from an iOS app

The context has `screen`, `version`, `build`, `commit`, `device`, and `os`. The attached
file is a screenshot.

1. Open the screenshot. Use the screen name to find the code.
2. Compare the commit with `main`. The phone can run an older build. A build from Xcode
   sends no commit.
3. Make the change under the rules of the app's repository. Test it.
4. Build and install it, as below. The prompt is the request to install.
5. Reply with the change and the commit that is now on the phone. If the install fails,
   give the reason, such as a locked phone.

## Install on the phone

Read `/playbook ios-builds` first. It names the Mac, the phone, and the signing rules.
Its `iphone-tailnet run` installs over USB, the same Wi-Fi, or Tailscale.

Use the **Debug** configuration. A Release build does not have the prompt sheet.

Add `OTHER_LDFLAGS` to the `xcodebuild` command. It puts the commit into the app, and the
next prompt then includes it. The path must be absolute:

```sh
git rev-parse --short HEAD | tr -d '\n' > /tmp/<app>-commit
xcodebuild … -configuration Debug -destination generic/platform=iOS \
  'OTHER_LDFLAGS=$(inherited) -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __app_commit -Xlinker /tmp/<app>-commit' build
```

Signing needs a desktop session. Over plain SSH it fails with `errSecInternalComponent`.
Run the build with `bb terminal run --machine <mac> zsh <script>`.

## Add the prompt sheet to an iOS app

1. Add the `AppPrompts` Swift package to the app target. Its repository is
   `projects/app-prompts` on the user's Forgejo server (`forgejo` skill). In XcodeGen:

   ```yaml
   packages:
     AppPrompts: { url: https://<forgejo-host>/projects/app-prompts.git, branch: main }
   targets:
     MyApp:
       dependencies: [{ package: AppPrompts }]
   ```

2. Add `import AppPrompts`. Call it once in the `init` of the `@main` app:

   ```swift
   init() { AppPrompts.start(app: "my-app") }
   ```

3. Set the thread: `bb tailnet-messages set my-app --thread <thread-id>`. Without this, the
   prompts go to the default thread.
4. Optional: set `AppPrompts.screen = "Name"` where the automatic screen name is not clear.

A double tap with three fingers opens the sheet. `AppPrompts.present()` opens it from code.

Local builds must use Debug, and TestFlight or App Store archives must use Release. This is
the Xcode default. A configuration with another name counts as Release unless its name
contains "Debug".

## Send from another place

`POST` JSON with `sender` and `message` to
`https://<bb-host>/api/v1/plugins/tailnet-messages/http/v1/messages`. The README of the
plugin has the fields and a curl example.

## Commands

```sh
bb tailnet-messages list [--json]
bb tailnet-messages set <sender> --thread <thread-id>
bb tailnet-messages set --default --thread <thread-id>
bb tailnet-messages remove <sender>
```
