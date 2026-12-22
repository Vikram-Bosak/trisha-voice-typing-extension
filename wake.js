// Ported from Vikram-Bosak/trisha-voice-agent (vani/voice.py)
// Detects "Hey Trisha" / "Trisha" / "हे तृषा" / "तृषा" / "त्रिशा" + sleep/stop/yes/no commands.
(function (root) {
  const WAKE_WORDS = new Set([
    "trisha", "trishaa", "trisa", "treesha", "trish", "trisha's", "trisha’s",
    "heytrisha", "hetrisha", "hitrisha", "haytrisha", "teresa", "tricia", "tresha",
    "त्रिशा", "त्रिश", "तीशा", "तृषा", "त्रिषा", "त्रिशां", "तिशा", "ट्रीशा"
  ]);

  const GREET = new Set([
    "hey", "hi", "hay", "he", "a", "ok", "okay", "hello", "suno", "arre", "are",
    "so", "oh", "o", "yo", "acha", "achha",
    "हे", "है", "हाय", "अरे", "सुनो", "ओके", "हेलो", "हैलो", "ए"
  ]);

  const SLEEP_RE = /\b(go to sleep|sleep now|that'?s all(?: for now)?|that is all|stop listening|you can rest|bas karo|so jao)\b|^\W*(?:trisha\W*)?sleep\W*$|^\W*(?:bas|बस|सो जाओ|बस करो)\W*$/i;
  const STOP_RE = /^\W*(?:stop|stop it|stop everything|cancel|ruko|ruko jao|ruk jao|रुको|रुक जाओ|बंद करो)\W*$/i;
  const YES_RE = /\b(yes|yeah|yep|yup|sure|ok|okay|do it|go ahead|confirm|proceed|allow|haan|ha|han|ji|kar do|karo|theek hai)\b|हाँ|हा|जी|कर दो|ठीक है|ठीक/i;
  const NO_RE = /\b(no|nope|nah|cancel|stop|don'?t|abort|mat karo|nahi|naa|na|rehne do)\b|नहीं|मत करो|मत|रहने दो/i;

  function similarity(a, b) {
    if (a === b) return 1;
    const lenA = a.length;
    const lenB = b.length;
    if (!lenA || !lenB) return 0;
    const dp = Array.from({ length: lenA + 1 }, () => new Array(lenB + 1).fill(0));
    for (let i = 0; i <= lenA; i++) dp[i][0] = i;
    for (let j = 0; j <= lenB; j++) dp[0][j] = j;
    for (let i = 1; i <= lenA; i++) {
      for (let j = 1; j <= lenB; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      }
    }
    return 1 - dp[lenA][lenB] / Math.max(lenA, lenB);
  }

  function isWakeWord(word) {
    const w = String(word || "").toLowerCase().replace(/^'+|'+$/g, "");
    if (!w) return false;
    if (WAKE_WORDS.has(w) || (w.endsWith("'s") && WAKE_WORDS.has(w.slice(0, -2)))) return true;
    if (/[^\x00-\x7F]/.test(w)) {
      for (const hey of ["हे", "है", "हाय", "ए"]) {
        if (w.startsWith(hey) && w.length > hey.length && WAKE_WORDS.has(w.slice(hey.length))) {
          return true;
        }
      }
      return false;
    }
    if (w.length < 4) return false;
    return Math.max(similarity(w, "trisha"), similarity(w, "treesha"), similarity(w, "heytrisha")) >= 0.78;
  }

  function splitWakeStart(text) {
    const str = String(text || "");
    const re = /[\w\u0900-\u097F']+/g;
    const tokens = [];
    let m;
    while ((m = re.exec(str)) !== null && tokens.length < 4) {
      tokens.push({ word: m[0], start: m.index, end: re.lastIndex });
    }
    for (let i = 0; i < tokens.length; i++) {
      const cur = tokens[i];
      const nxt = tokens[i + 1];
      if (isWakeWord(cur.word)) {
        return { called: true, command: str.slice(cur.end).replace(/^[\s,.!?:;\-।]+|[\s,.!?:;\-।]+$/g, "") };
      }
      if (nxt && GREET.has(cur.word.toLowerCase()) && isWakeWord(cur.word + nxt.word)) {
        return { called: true, command: str.slice(nxt.end).replace(/^[\s,.!?:;\-।]+|[\s,.!?:;\-।]+$/g, "") };
      }
      if (nxt && GREET.has(cur.word.toLowerCase()) && isWakeWord(nxt.word)) {
        return { called: true, command: str.slice(nxt.end).replace(/^[\s,.!?:;\-।]+|[\s,.!?:;\-।]+$/g, "") };
      }
      if (!GREET.has(cur.word.toLowerCase())) {
        return { called: false, command: "" };
      }
    }
    return { called: false, command: "" };
  }

  function splitWake(text) {
    const first = splitWakeStart(text);
    if (first.called) return first;
    const parts = String(text || "").trim().split(/(?<=[.!?।])\s+/);
    for (let i = 1; i < parts.length; i++) {
      const res = splitWakeStart(parts.slice(i).join(" "));
      if (res.called) return res;
    }
    return { called: false, command: String(text || "").trim() };
  }

  function isSleep(text) {
    return SLEEP_RE.test(String(text || "").trim());
  }

  function isStop(text) {
    return STOP_RE.test(String(text || "").trim());
  }

  function isYes(text) {
    const s = String(text || "");
    return YES_RE.test(s) && !NO_RE.test(s);
  }

  function isNo(text) {
    return NO_RE.test(String(text || ""));
  }

  root.TrishaWake = { splitWake, isSleep, isStop, isYes, isNo };
})(typeof globalThis !== "undefined" ? globalThis : self);
