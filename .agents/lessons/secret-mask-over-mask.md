# Mask all text after a secret key; do not parse where a value ends

date: 2026-12-02
status: verified
scope: code that masks secrets in text that goes into prompts or messages (for example `redactSecrets` in `plugins/inbox/store.ts`)
keywords: redact, mask, secret, password, token, Bearer, review loop, regex
evidence: inbox 0.2.0 (PR #35). A mask that tried to find where each value ends took about ten focused review rounds; each round found a new leak in one more format: JSON escapes, shell escapes, YAML doubled quotes, `.env` spaces, URL query commas, line breaks, encoded names, emoji widths. Masking the whole rest of the text after a secret key (and after `Bearer`), and each prefixed token or long run to the next whitespace, ended the loop: a regression check and a 1.6M-input differential fuzz found no leak.
action: Over-mask from the start: after a secret word and its separator, mask the rest of the text; mask token-like words up to whitespace. Write the limits in the code comment. Give each reviewer those limits, ask for all findings in one reply, and after a structural fix limit the next round to regressions against the parent. Check a mask change with a differential fuzz against the previous version.
verify: the mask tests in `plugins/inbox/server.test.ts` ("masks all text after a secret key, whatever the value format") pass, and a fuzz shows no character that the previous version masked left in clear text.
retire-when: the plugins share a tested redaction helper with these rules.
