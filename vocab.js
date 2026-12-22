// Ported from trisha-voice-agent/vani/vocab.py
// Fixes commonly misheard capitalized names using a consonant-skeleton sound map.
(function (root) {
  const DEFAULT_NAMES = [
    "Claude", "Trisha", "Vani", "Upwork", "Filmora", "Gemini", "Langfuse",
    "Miro", "Excalidraw", "NitMonk", "GitHub", "Grafana", "Coursera",
    "Udemy", "LinkedIn", "Gmail", "YouTube", "Chrome", "WhatsApp", "ChatGPT"
  ];

  const COMMON = new Set([
    "cloud", "clouds", "cold", "colt", "cult", "clout", "could", "called",
    "quilt", "clued", "glide", "fan", "fun", "fine", "phone", "van", "vine",
    "when", "win", "wine", "fen", "fin", "vain", "vein", "more", "mere",
    "mire", "mirror", "mary", "moore", "mira", "mayor", "maori", "gimmie",
    "gym", "game", "gamey", "upward", "upwards", "film", "films", "grafana",
    "you", "youtube", "link", "linked", "mail", "email"
  ]);

  const MAP = { c: "k", q: "k", d: "t", b: "p", z: "s", v: "f", w: "f", j: "g" };

  function soundKey(word) {
    let w = word.toLowerCase().replace(/ph/g, "f").replace(/ck/g, "k");
    w = w.replace(/[^a-z]/g, "").split("").map((ch) => MAP[ch] || ch).join("");
    if (!w) return "";
    const first = "aeiouy".includes(w[0]) ? "a" : w[0];
    const rest = w.slice(1).replace(/[aeiouyh]/g, "");
    return (first + rest).replace(/(.)\1+/g, "$1");
  }

  function fixNames(text, extraCsv) {
    if (!text) return "";
    const extra = String(extraCsv || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const lookup = new Map();
    for (const name of [...extra, ...DEFAULT_NAMES]) {
      const k = soundKey(name);
      if (k && !lookup.has(k)) lookup.set(k, name);
    }
    return text.replace(/[A-Za-z]+/g, (word) => {
      if (word.length < 3 || word[0] !== word[0].toUpperCase() || word[0] === word[0].toLowerCase()) {
        return word;
      }
      if (COMMON.has(word.toLowerCase())) return word;
      const known = lookup.get(soundKey(word));
      if (!known || known.toLowerCase() === word.toLowerCase()) return word;
      return known;
    });
  }

  root.TrishaVocab = { fixNames, DEFAULT_NAMES };
})(typeof globalThis !== "undefined" ? globalThis : self);
