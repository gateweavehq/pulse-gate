# Approve risky Claude Code commands on your phone

Use Node.js 20 or later. Keep `pulsegate-hook.mjs` and `patterns.mjs` together in a trusted directory. Replace the absolute path in your Claude Code `settings.json` with the path to the hook.

```json
{
  "hooks": {
    "PreToolUse": [{
      "matcher": "Bash",
      "hooks": [{
        "type": "command",
        "command": "node /path/to/pulsegate-hook.mjs",
        "timeout": 300
      }]
    }]
  }
}
```

Set the executor key in the shell that launches Claude Code. Never put it in settings.json. In Bash, enter it without echoing it or saving it in shell history.

```bash
read -rs -p "PulseGate executor key " PULSEGATE_EXECUTOR_KEY
export PULSEGATE_EXECUTOR_KEY
claude
```

The default server is https://pulse-staging.gateweave.com. Only set `PULSEGATE_URL` to a server you trust with the key and command text. The hook waits 240 seconds by default. Keep the hook's `timeout` larger than `PULSEGATE_HOOK_WAIT_S` (maximum wait 540 seconds).

For a match, open the PulseGate inbox on your phone. Check the complete command, working folder and risk before approving with your passkey. The hook allows Claude Code to proceed only after redeeming the one-use receipt. Rejection, expiry and timeout block the command. Connection problems or a missing key request Claude Code's normal prompt.

Pattern matching is a speed bump. It provides no sandbox and obfuscated commands can slip past. Unmatched commands use Claude Code's usual permissions. Set `PULSEGATE_HOOK_PATTERNS` to a trusted text file with one additional case-insensitive JavaScript regular expression per line, without delimiters.
