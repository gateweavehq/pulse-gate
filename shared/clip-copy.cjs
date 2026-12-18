const defaultDays = 30;

function consentHeaders({ mode, days }) {
  const period = days + (days === 1 ? " day" : " days");
  const immediate = "We delete it right away and never store it.";
  return {
    "X-Clip-Consent": mode === "all"
      ? `This is a test environment. Your video is kept encrypted for ${period} to fix problems, then deleted.`
      : mode === "optin" ? "Unless you choose to keep your video, we delete it right away and never store it." : immediate,
    ...(mode === "optin" ? { "X-Clip-Option": `Help improve the check: keep my video for ${period}` } : {}),
  };
}

// The public site covers all environments. Both published copies are checked in test/site.test.mjs.
const privacy = [
  `By default, we delete the video after the check. In a test environment, we keep every video to fix problems. If we offer a checkbox to help improve the check, we keep your video only if you tick it. You can continue without ticking it.`,
  `We keep one encrypted copy in Cloudflare R2 for the period shown before you start the camera (normally ${defaultDays} days), then delete it automatically. To request earlier deletion, email privacy@gateweave.com with the date, time and time zone of your check.`,
  `Legal review (to confirm with a lawyer). Confirm the basis for keeping videos and the process for handling deletion requests.`,
];

module.exports = { defaultDays, consentHeaders, privacy };
