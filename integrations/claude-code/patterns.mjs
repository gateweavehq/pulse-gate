export const riskyPatterns = [
  /\brm\s+-(?:rf|fr)\s+[^\s;&|]/i,
  /\bgit\s+push\b[^;&|\n]*?\s(?:--force|-f)(?=$|[\s;&|])/i,
  /\bgit\s+reset\b[^;&|\n]*?\s--hard\b/i,
  /\bgit\s+clean\s+-(?:fd|df)\b/i,
  /\bwrangler\s+deploy\b/i,
  /\bwrangler\s+d1\s+execute\b[^;&|\n]*?\s--remote\b/i,
  /\bwrangler\s+delete\b/i,
  /\bp?npm\s+publish\b/i,
  /\bdrop\s+table\b/i,
  /\bdelete\s+from\b(?![^;]*\bwhere\b)/i,
  /\btruncate\b/i,
  /\bkubectl\s+delete\b/i,
  /\bterraform\s+(?:apply|destroy)\b/i,
  /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:ba)?sh\b/i,
  /\bchmod\s+-R\s+777\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
];

export const isRisky = command => riskyPatterns.some(pattern => pattern.test(command));
