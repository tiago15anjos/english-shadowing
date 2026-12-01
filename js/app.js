/* English Shadowing — main app. Vanilla JS, no build step.
 * Data lives in localStorage (progress, cards, settings) and IndexedDB (cached audio).
 */
(() => {
  "use strict";

  // ---------------------------------------------------------------- helpers
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const DAY = 24 * 60 * 60 * 1000;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const store = {
    get(k, d) { try { const v = localStorage.getItem("es." + k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem("es." + k, JSON.stringify(v)); } catch (e) { toast("Não consegui salvar: " + e.message); } },
  };

  let toastTimer;
  function toast(msg, ms = 3500) {
    const t = $("#toast");
    t.innerHTML = msg;
    t.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), ms);
  }

  const dayKey = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

  // ---------------------------------------------------------------- settings
  const DEFAULT_SETTINGS = {
    apiKey: "", voiceId: "21m00Tcm4TlvDq8ikWAM", model: "eleven_multilingual_v2",
    slow: 0.75, autoAdd: true, pass: 80, showPt: false, hideText: false,
    strict: true, engine: "chrome", azureKey: "", azureRegion: "eastus",
  };
  const PRESET_VOICES = [
    { id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel (feminina, americana)" },
    { id: "pNInz6obpgDQGcFmaJgB", name: "Adam (masculina, americana)" },
    { id: "EXAVITQu4vr4xnSDxMaL", name: "Sarah (feminina, americana)" },
    { id: "TX3LPaxmHKxFdv7VOQHJ", name: "Liam (masculina, americana)" },
    { id: "XB0fDUnXU5powFXDhCwa", name: "Charlotte (feminina)" },
  ];
  let settings = { ...DEFAULT_SETTINGS, ...store.get("settings", {}) };
  const saveSettingsObj = () => store.set("settings", settings);

  // ---------------------------------------------------------------- lessons
  const CUSTOM_ID = "custom";
  function customLesson() {
    const items = store.get("custom", []);
    return {
      id: CUSTOM_ID, number: "★", title: "Minhas frases", subtitle: "Frases que você mesmo adicionou",
      sections: [{ key: "custom", title: "Minhas frases", items }],
    };
  }
  // Lesson packs imported by the learner (e.g. the private book file). Kept only in this browser.
  const VOCAB_KEYS = new Set(["vocab", "idioms", "ordinals"]);
  function packLessons() {
    return store.get("packs", []).flatMap((p) => (p.lessons || []).map((l) => ({ ...l, group: p.name })));
  }
  const allLessons = () => [...packLessons(), ...window.LESSONS.map((l) => ({ ...l, group: "Lições do app" })), { ...customLesson(), group: "Suas frases" }];
  const getLesson = (id) => allLessons().find((l) => l.id === id) || window.LESSONS[0];
  const sentenceId = (lessonId, sIdx, item, iIdx) => item.id || `${lessonId}-${sIdx}-${iIdx}`;
  function lessonSentences(lesson) {
    const out = [];
    lesson.sections.forEach((sec, sIdx) => sec.items.forEach((it, iIdx) => out.push({ ...it, sid: sentenceId(lesson.id, sIdx, it, iIdx), sIdx })));
    return out;
  }

  // Glossary (English word -> Portuguese) built from the lessons, for flashcards.
  let glossary = {};
  function rebuildGlossary() {
    glossary = {};
    for (const l of [...packLessons(), ...window.LESSONS]) {
      for (const v of l.verbs || []) {
        v.forms.replace(/\(.*?\)/g, "").split(/[,/]/).map((f) => f.trim().replace(/^to /, "").toLowerCase())
          .filter(Boolean).forEach((f) => { if (!glossary[f]) glossary[f] = v.pt; });
      }
      for (const sec of l.sections) for (const it of sec.items) {
        const w = it.word || (VOCAB_KEYS.has(sec.key) ? it.en : null);
        const pt = it.wordPt || (VOCAB_KEYS.has(sec.key) ? it.pt : null);
        const k = w && w.toLowerCase().replace(/^to /, "");
        if (k && pt && !glossary[k]) glossary[k] = pt;
      }
    }
  }
  rebuildGlossary();

  // ---------------------------------------------------------------- state
  let pos = store.get("pos", { lesson: "l1", section: 0, index: 0 });
  let attempts = store.get("attempts", []); // {t, lesson, sid, target, said, score, missed}
  let cards = store.get("cards", []);       // {id, front, back, example, examplePt, box, due, created, lapses, reviews}

  const saveAttempts = () => store.set("attempts", attempts);
  const saveCards = () => { store.set("cards", cards); updateDueBadge(); };
  const savePos = () => store.set("pos", pos);

  // ---------------------------------------------------------------- audio cache (IndexedDB)
  const audioDB = (() => {
    let dbp;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open("es-audio", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("clips");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const tx = async (mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction("clips", mode);
        const req = fn(t.objectStore("clips"));
        t.oncomplete = () => res(req && req.result);
        t.onerror = () => rej(t.error);
      });
    };
    return {
      get: (k) => tx("readonly", (s) => s.get(k)),
      put: (k, v) => tx("readwrite", (s) => s.put(v, k)),
      count: () => tx("readonly", (s) => s.count()),
      clear: () => tx("readwrite", (s) => s.clear()),
    };
  })();

  // ---------------------------------------------------------------- text to speech
  let currentAudio = null;
  function stopAudio() {
    if (currentAudio) { currentAudio.pause(); currentAudio = null; }
    if (window.speechSynthesis) speechSynthesis.cancel();
  }

  async function elevenClip(text) {
    const key = `${settings.voiceId}|${settings.model}|${text}`;
    const cached = await audioDB.get(key).catch(() => null);
    if (cached) return cached;
    const resp = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(settings.voiceId)}?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "xi-api-key": settings.apiKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({ text, model_id: settings.model, voice_settings: { stability: 0.6, similarity_boost: 0.75 } }),
    });
    if (!resp.ok) {
      let detail = "";
      try { const j = await resp.json(); detail = j.detail?.message || j.detail?.status || JSON.stringify(j.detail || j); } catch {}
      throw new Error(`ElevenLabs ${resp.status} ${detail}`);
    }
    const blob = await resp.blob();
    await audioDB.put(key, blob).catch(() => {});
    refreshCacheInfo();
    return blob;
  }

  function playBlob(blob, rate = 1) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const a = new Audio(url);
      a.playbackRate = rate;
      a.preservesPitch = true;
      currentAudio = a;
      a.onended = a.onerror = () => { URL.revokeObjectURL(url); resolve(isFinite(a.duration) ? a.duration / rate : null); };
      a.play().catch(() => resolve());
    });
  }

  function browserSpeak(text, rate) {
    return new Promise((resolve) => {
      if (!window.speechSynthesis) return resolve();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "en-US";
      u.rate = rate;
      const voices = speechSynthesis.getVoices();
      const v = voices.find((x) => x.lang === "en-US" && /Google|Natural|Samantha/i.test(x.name)) || voices.find((x) => x.lang.startsWith("en"));
      if (v) u.voice = v;
      u.onend = u.onerror = () => resolve();
      speechSynthesis.speak(u);
    });
  }

  let warnedEleven = false;
  async function speak(text, slow = false) {
    stopAudio();
    if (settings.apiKey) {
      try {
        const blob = await elevenClip(text);
        return playBlob(blob, slow ? Number(settings.slow) : 1);
      } catch (e) {
        if (!warnedEleven) { toast(`Não consegui usar a ElevenLabs (${esc(e.message)}). Usando a voz do navegador.`, 6000); warnedEleven = true; }
      }
    }
    return browserSpeak(text, slow ? 0.7 : 0.95);
  }

  // ---------------------------------------------------------------- speech recognition + recording
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) $("#browserWarning").classList.remove("hidden");

  let micStream = null;
  let recognizing = null; // {rec, recorder, stop}
  let lastRecording = null; // Blob

  async function getMic() {
    if (micStream && micStream.active) return micStream;
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    return micStream;
  }

  // Listens until the learner stops talking (or clicks again). Resolves with
  // { alternatives: [string], audio: Blob|null }.
  async function listen(onInterim, longAnswer = false) {
    if (!SR) throw new Error("no-speech-api");
    let recorder = null, chunks = [];
    try {
      const stream = await getMic();
      recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      recorder.start();
    } catch (e) { recorder = null; }

    return new Promise((resolve, reject) => {
      const rec = new SR();
      rec.lang = "en-US";
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 3;
      const segments = []; // per final result: [alt1, alt2, ...]
      const confidences = [];
      let silenceTimer = null, heardSomething = false, error = null;

      const armSilence = (ms) => { clearTimeout(silenceTimer); silenceTimer = setTimeout(() => rec.stop(), ms); };
      armSilence(8000); // give up if nothing is said

      rec.onresult = (e) => {
        let interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) { segments[i] = [...r].map((a) => a.transcript.trim()); confidences[i] = r[0].confidence; }
          else interim += r[0].transcript;
        }
        heardSomething = true;
        const finalText = segments.filter(Boolean).map((s) => s[0]).join(" ");
        onInterim && onInterim((finalText + " " + interim).trim());
        armSilence(longAnswer ? 3500 : 1800);
      };
      rec.onerror = (e) => { error = e.error; };
      rec.onend = () => {
        clearTimeout(silenceTimer);
        recognizing = null;
        const finish = () => {
          const audio = chunks.length ? new Blob(chunks, { type: recorder?.mimeType || "audio/webm" }) : null;
          if (error && error !== "no-speech" && error !== "aborted") return reject(new Error(error));
          const confs = confidences.filter((c) => typeof c === "number" && c > 0);
          const confidence = confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : null;
          resolve({ alternatives: combineSegments(segments.filter(Boolean)), audio, heard: heardSomething, confidence });
        };
        if (recorder && recorder.state !== "inactive") { recorder.onstop = finish; recorder.stop(); }
        else finish();
      };
      recognizing = { stop: () => rec.stop() };
      rec.start();
    });
  }

  // Build candidate transcripts from per-segment alternatives (kept small).
  function combineSegments(segs) {
    if (!segs.length) return [""];
    let combos = [""];
    for (const alts of segs) {
      const next = [];
      for (const c of combos) for (const a of alts.slice(0, 3)) next.push((c + " " + a).trim());
      combos = next.slice(0, 27);
    }
    return combos;
  }

  // ---------------------------------------------------------------- tabs
  function showTab(name) {
    $$(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    $$(".panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + name));
    stopAudio();
    if (name === "flashcards") renderFlashcards();
    if (name === "progress") renderProgress();
    if (name === "settings") renderSettings();
    if (name === "shadowing") renderShadowing();
  }
  $$(".tab").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

  // ================================================================= SHADOWING
  function bestScores() {
    const best = {};
    for (const a of attempts) best[a.sid] = Math.max(best[a.sid] || 0, a.score);
    return best;
  }

  function lessonProgress(lesson, best = bestScores()) {
    const sents = lessonSentences(lesson);
    if (!sents.length) return { done: 0, total: 0, pct: 0 };
    const done = sents.filter((s) => (best[s.sid] || 0) >= settings.pass).length;
    return { done, total: sents.length, pct: Math.round((done / sents.length) * 100) };
  }

  function renderLessonList() {
    const best = bestScores();
    let lastGroup = null;
    $("#lessonList").innerHTML = allLessons().map((l) => {
      const p = lessonProgress(l, best);
      const head = l.group !== lastGroup ? `<li class="group">${esc(l.group)}</li>` : "";
      lastGroup = l.group;
      return head + `<li class="${l.id === pos.lesson ? "active" : ""}" data-id="${l.id}">
        <div class="ll-title"><span class="ll-num">${esc(l.number)}</span> ${esc(l.title)}</div>
        <div class="bar"><div style="width:${p.pct}%"></div></div>
        <div class="muted small">${p.done}/${p.total} dominadas</div></li>`;
    }).join("");
    $$("#lessonList li[data-id]").forEach((li) => li.addEventListener("click", () => {
      pos = { lesson: li.dataset.id, section: 0, index: 0 }; savePos(); renderShadowing();
    }));
  }

  function currentSection() {
    const lesson = getLesson(pos.lesson);
    const sec = lesson.sections[pos.section] || lesson.sections[0];
    return { lesson, sec };
  }
  function currentItem() {
    const { lesson, sec } = currentSection();
    const items = sec.items;
    if (!items.length) return null;
    pos.index = Math.max(0, Math.min(pos.index, items.length - 1));
    const it = items[pos.index];
    return { ...it, sid: sentenceId(lesson.id, pos.section, it, pos.index), lesson };
  }

  function renderShadowing() {
    renderLessonList();
    const { lesson, sec } = currentSection();
    if (!lesson.sections[pos.section]) pos.section = 0;

    // header + grammar box
    let header = `<h2>${lesson.id === CUSTOM_ID ? "" : `Lesson ${esc(lesson.number)} · `}${esc(lesson.title)}</h2><p class="muted">${esc(lesson.subtitle || "")}</p>`;
    header = `<div class="eyebrow">${esc(lesson.group || "")}</div>` + header;
    if (lesson.grammarPt) {
      header += `<details class="card grammar"><summary>Gramática e verbos da lição</summary>
        <p>${esc(lesson.grammarPt)}</p>
        ${lesson.verbs ? `<table class="table">${lesson.verbs.map((v) => `<tr><td><b>${esc(v.forms)}</b></td><td class="muted">${esc(v.pt)}</td></tr>`).join("")}</table>` : ""}
      </details>`;
    }
    if (lesson.text && lesson.text.length && sectionMode(sec) !== "read") {
      header += `<details class="card grammar reading"${lesson.sections.some((s) => sectionMode(s) === "read") ? "" : " open"}><summary>${esc(lesson.textTitle || "Texto da lição")}</summary>
        ${lesson.text.map((p) => `<p>${esc(p)}</p>`).join("")}
        ${lesson.notes && lesson.notes.length ? `<p class="muted small">${lesson.notes.map(esc).join("<br>")}</p>` : ""}
      </details>`;
    }
    $("#lessonHeader").innerHTML = header;

    // section chips
    const best = bestScores();
    $("#sectionChips").innerHTML = lesson.sections.map((s, i) => {
      const done = s.items.filter((it, j) => (best[sentenceId(lesson.id, i, it, j)] || 0) >= settings.pass).length;
      return `<button class="chip ${i === pos.section ? "active" : ""}" data-i="${i}">${esc(s.title)} <span class="muted">${done}/${s.items.length}</span></button>`;
    }).join("");
    $$("#sectionChips .chip").forEach((c) => c.addEventListener("click", () => { pos.section = +c.dataset.i; pos.index = 0; savePos(); renderShadowing(); }));

    // custom sentence editor
    const isCustom = lesson.id === CUSTOM_ID;
    $("#customEditor").classList.toggle("hidden", !isCustom);
    if (isCustom) renderCustomList();

    renderSentence();
  }

  // Section modes: "shadow" (listen & repeat), "write" (PT -> type EN), "answer" (hear a question, answer freely).
  function sectionMode(sec) {
    if (!sec) return "shadow";
    if (sec.mode) return sec.mode;
    if (sec.key === "writing") return "write";
    if (sec.key === "questions") return "answer";
    return "shadow";
  }
  const currentMode = () => sectionMode(currentSection().sec);
  let writeChecked = false;

  function renderSentence() { renderSentenceCard(); renderBoard(); }

  // ---- side board: what is already done in this section, and how much is left
  function renderBoard() {
    const board = $("#doneBoard");
    const { lesson, sec } = currentSection();
    if (!lesson || !sec || lesson.id === CUSTOM_ID) { board.classList.add("hidden"); return; }
    const mode = sectionMode(sec);
    if (mode === "read") { renderReadBoard(board, lesson, sec); return; }
    const best = bestScores();
    const items = sec.items.map((it, j) => ({ it, j, sid: sentenceId(lesson.id, pos.section, it, j) }));
    const done = items.filter((x) => (best[x.sid] || 0) >= settings.pass);
    const left = items.length - done.length;
    const title = mode === "write" ? "Frases superadas" : mode === "answer" ? "Perguntas respondidas" : "Frases dominadas";
    const pct = Math.round((done.length / items.length) * 100);
    const chipCount = $(`#sectionChips .chip[data-i="${pos.section}"] .muted`);
    if (chipCount) chipCount.textContent = `${done.length}/${items.length}`;
    board.innerHTML = `<h4>${title}</h4>
      <div class="board-count"><b>${done.length}</b> de ${items.length}</div>
      <div class="bar"><span style="width:${pct}%"></span></div>
      <p class="muted small">${left ? `Faltam <b>${left}</b> ${left === 1 ? "frase" : "frases"} para terminar.` : "Tarefa concluída! 🎉"}</p>
      <ol class="board-list">${done.map((x) => `<li data-j="${x.j}" class="${x.j === pos.index ? "current" : ""}" title="Abrir">
        <span class="ck">✓</span><span class="bt">${esc(x.it.en)}</span>${mode === "write" && (best[x.sid + "~say"] || 0) >= settings.pass ? `<span class="mic" title="Pronúncia aprovada">🎙</span>` : ""}</li>`).join("") || `<li class="empty muted small">As frases que você acertar aparecem aqui.</li>`}</ol>`;
    board.classList.remove("hidden");
    $$("#doneBoard li[data-j]").forEach((li) => li.addEventListener("click", () => { pos.index = +li.dataset.j; savePos(); stopAudio(); renderSentence(); }));
  }


  // ================================================================ reading aloud (conversation texts)
  // Flow: 1) listen to the whole text while reading along  2) record your own reading  3) feedback on
  // accuracy, pace (words per minute), pauses and hesitations; with the Microsoft engine also
  // pronunciation, fluency and intonation scores, and pauses in the wrong place.
  const readKey = () => `${currentSection().lesson.id}:${pos.section}`;
  const readSid = () => sentenceId(currentSection().lesson.id, pos.section, currentSection().sec.items[0], 0);
  const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

  // Display tokens that line up 1:1 with Compare's tokens (hyphenated words count as two).
  function readTokens(text) {
    const out = [];
    for (const w of String(text).split(/\s+/).filter(Boolean))
      for (const part of w.split(/(?<=[—–-])/)) {
        if (!part.replace(/[—–-]/g, "")) { if (out.length) out[out.length - 1] += part; }
        else out.push(part);
      }
    return out;
  }
  function readSpans(text, statuses, marks, offset = 0) {
    return readTokens(text).map((w, i) => {
      const k = offset + i;
      const st = statuses ? statuses[k] || "" : "";
      const mk = marks && marks[k] ? `<i class="brk ${marks[k].cls}" title="${esc(marks[k].title)}">${marks[k].sym}</i>` : "";
      return `${mk}<span class="w ${st}" data-w="${esc(w)}">${esc(w)}</span>${/[—–-]$/.test(w) ? "" : " "}`;
    }).join("");
  }

  function renderReadCard(sec, statuses, marks) {
    const card = $("#sentenceCard");
    $("#counter").innerHTML = `<span class="steps"><b>1</b> Ouça o texto e acompanhe a leitura <b>2</b> Grave você lendo o texto inteiro <b>3</b> Veja o feedback</span>`;
    card.dataset.mode = "read";
    $(".toggles").classList.add("hidden");
    $("#writeBox").classList.add("hidden");
    $("#targetPt").classList.add("hidden");
    $("#targetText").classList.remove("blurred");
    ["#btnPlay", "#btnSlow", "#btnRecord"].forEach((b) => $(b).classList.remove("hidden"));
    $("#btnRecord").textContent = "● Gravar minha leitura";
    $("#hint").textContent = "Dica: clique numa palavra para ouvir a pronúncia.";
    let off = 0;
    $("#targetText").innerHTML = sec.items.map((p, i) => {
      const html = `<p class="para" data-p="${i}">${readSpans(p.en, statuses, marks, off)}</p>`;
      off += readTokens(p.en).length;
      return html;
    }).join("") + (currentSection().lesson.notes ? `<p class="muted small notes">${currentSection().lesson.notes.map(esc).join("<br>")}</p>` : "");
    bindWordClicks($("#targetText"), { en: sec.items.map((p) => p.en).join(" "), pt: "" });
  }

  // 1) Listen: the whole text, one paragraph at a time, highlighting where the voice is.
  let readPlayToken = 0;
  async function playReading(slow) {
    const btn = slow ? $("#btnSlow") : $("#btnPlay");
    if (btn.dataset.playing) { readPlayToken++; stopAudio(); return; }
    const token = ++readPlayToken;
    $$("#btnPlay, #btnSlow").forEach((b) => { delete b.dataset.playing; });
    btn.dataset.playing = "1";
    const label = btn.textContent; btn.textContent = "■ Parar";
    const items = currentSection().sec.items;
    let total = 0, complete = true;
    for (let i = 0; i < items.length; i++) {
      if (token !== readPlayToken) { complete = false; break; }
      $$("#targetText .para").forEach((p) => p.classList.toggle("speaking", +p.dataset.p === i));
      const t = performance.now();
      const d = await speak(items[i].en.replace(/^•\s*/, ""), slow);
      total += typeof d === "number" ? d : (performance.now() - t) / 1000;
    }
    if (token !== readPlayToken) complete = false;
    $$("#targetText .para").forEach((p) => p.classList.remove("speaking"));
    btn.textContent = label; delete btn.dataset.playing;
    if (complete && !slow) {
      const m = store.get("modelDur", {}); m[readKey()] = Math.round(total * 10) / 10; store.set("modelDur", m);
      toast("Agora é a sua vez: clique em ● Gravar minha leitura e leia o texto inteiro.", 5000);
    }
  }

  // 2) Record: Chrome recognition restarts by itself during long readings; the microphone keeps recording.
  function listenLong(onInterim) {
    return new Promise(async (resolve, reject) => {
      let stream;
      try { stream = await getMic(); } catch (e) { return reject(e); }
      const chunks = [];
      let recorder = null;
      try { recorder = new MediaRecorder(stream); recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data); recorder.start(1000); } catch { recorder = null; }
      const t0 = performance.now();
      const sessions = [];
      let rec = null, stopped = false, finished = false, error = null, lastHeard = performance.now();
      const text = () => sessions.flat().filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      const finish = () => {
        if (finished) return; finished = true; clearInterval(timer); recognizing = null;
        const done = () => resolve({ text: text(), audio: chunks.length ? new Blob(chunks, { type: recorder?.mimeType || "audio/webm" }) : null, error, seconds: (performance.now() - t0) / 1000 });
        if (recorder && recorder.state !== "inactive") { recorder.onstop = done; recorder.stop(); } else done();
      };
      const stop = () => { if (stopped) return; stopped = true; try { rec.stop(); } catch { finish(); } };
      const startRec = () => {
        rec = new SR(); rec.lang = "en-US"; rec.continuous = true; rec.interimResults = true; rec.maxAlternatives = 1;
        const local = []; sessions.push(local);
        rec.onresult = (e) => {
          let interim = "";
          for (let i = e.resultIndex; i < e.results.length; i++) {
            const r = e.results[i];
            if (r.isFinal) local[i] = r[0].transcript.trim(); else interim += r[0].transcript;
          }
          lastHeard = performance.now();
          onInterim && onInterim((text() + " " + interim).trim());
        };
        rec.onerror = (e) => { if (e.error !== "no-speech" && e.error !== "aborted") error = e.error; };
        rec.onend = () => { if (!stopped && !error) { try { startRec(); return; } catch {} } finish(); };
        rec.start();
      };
      const timer = setInterval(() => { if (performance.now() - lastHeard > 10000) stop(); }, 500);
      recognizing = { stop };
      try { startRec(); } catch (e) { error = e.message; finish(); }
    });
  }

  // Microsoft: continuous pronunciation assessment of the whole text, with prosody.
  async function assessReadingAzure(text, onInterim) {
    const SDK = await loadSpeechSDK();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = []; let recorder = null;
    try { recorder = new MediaRecorder(stream); recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data); recorder.start(1000); } catch { recorder = null; }
    const speechConfig = SDK.SpeechConfig.fromSubscription(settings.azureKey, settings.azureRegion);
    speechConfig.speechRecognitionLanguage = "en-US";
    const pa = new SDK.PronunciationAssessmentConfig(text, SDK.PronunciationAssessmentGradingSystem.HundredMark, SDK.PronunciationAssessmentGranularity.Phoneme, true);
    pa.phonemeAlphabet = "IPA";
    try { pa.enableProsodyAssessment = true; } catch {}
    const rec = new SDK.SpeechRecognizer(speechConfig, SDK.AudioConfig.fromStreamInput(stream));
    pa.applyTo(rec);
    const segs = []; let partial = "", err = null, lastHeard = performance.now(), stopFn = () => {};
    const t0 = performance.now();
    rec.recognizing = (_s, e) => { partial = e.result.text; lastHeard = performance.now(); onInterim && onInterim((segs.map((s) => s.text).join(" ") + " " + partial).trim()); };
    rec.recognized = (_s, e) => {
      partial = "";
      if (e.result.reason !== SDK.ResultReason.RecognizedSpeech) return;
      try {
        const j = JSON.parse(e.result.properties.getProperty(SDK.PropertyId.SpeechServiceResponse_JsonResult));
        const nb = (j.NBest || [])[0];
        if (nb) segs.push({ text: e.result.text, scores: nb.PronunciationAssessment || {}, words: nb.Words || [] });
      } catch {}
    };
    rec.canceled = (_s, e) => {
      if (e.reason === SDK.CancellationReason.Error) err = /401|auth/i.test(e.errorDetails || "") ? "chave ou região do Azure inválida" : (e.errorDetails || "erro na Microsoft");
      stopFn();
    };
    await new Promise((res, rej) => rec.startContinuousRecognitionAsync(res, (e) => rej(new Error(e))));
    return new Promise((resolve) => {
      let stopped = false;
      const timer = setInterval(() => { if (performance.now() - lastHeard > 10000) stopFn(); }, 500);
      stopFn = () => {
        if (stopped) return; stopped = true; clearInterval(timer);
        const end = async () => {
          try { rec.close(); } catch {}
          const audio = await new Promise((res) => {
            if (!recorder || recorder.state === "inactive") return res(chunks.length ? new Blob(chunks) : null);
            recorder.onstop = () => res(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
            recorder.stop();
          });
          stream.getTracks().forEach((t) => t.stop());
          recognizing = null;
          resolve({ segs, err, audio, text: segs.map((s) => s.text).join(" "), seconds: (performance.now() - t0) / 1000 });
        };
        rec.stopContinuousRecognitionAsync(end, end);
      };
      recognizing = { stop: () => stopFn() };
    });
  }

  // Where the voice is and where the silences are, from the recording itself.
  async function analyzeSpeech(blob) {
    try {
      const ctx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 44100, 44100);
      const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
      const data = buf.getChannelData(0), sr = buf.sampleRate, hop = Math.round(sr * 0.02);
      const rms = [];
      for (let i = 0; i + hop <= data.length; i += hop) {
        let s = 0; for (let k = i; k < i + hop; k++) s += data[k] * data[k];
        rms.push(Math.sqrt(s / hop));
      }
      if (rms.length < 10) return null;
      const sorted = [...rms].sort((a, b) => a - b);
      const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
      const noise = q(0.1), loud = q(0.95);
      if (loud < 0.003) return null;
      const thr = noise + 0.15 * (loud - noise);
      const voiced = rms.map((v) => v > thr);
      const first = voiced.indexOf(true), last = voiced.lastIndexOf(true);
      if (first < 0) return null;
      const pauses = [];
      let run = 0;
      for (let i = first; i <= last; i++) {
        if (!voiced[i]) run++;
        else { if (run * 0.02 >= 0.3) pauses.push({ at: (i - run - first) * 0.02, len: run * 0.02 }); run = 0; }
      }
      const span = (last - first + 1) * 0.02;
      const bars = 140, step = (last - first + 1) / bars, env = [];
      for (let b = 0; b < bars; b++) {
        const a = Math.floor(first + b * step), z = Math.max(a + 1, Math.floor(first + (b + 1) * step));
        let m = 0, v = 0; for (let i = a; i < z; i++) { m = Math.max(m, rms[i]); if (voiced[i]) v++; }
        env.push({ h: Math.min(1, m / loud), voiced: v / (z - a) > 0.3 });
      }
      return { span, pauses, env };
    } catch (e) { return null; }
  }

  // Azure words -> display statuses + markers for pauses in the wrong place.
  function azureReading(text, az) {
    const words = az.segs.flatMap((s) => s.words);
    const ref = words.filter((w) => w.PronunciationAssessment?.ErrorType !== "Insertion");
    const cmp = Compare.compare(text, az.text);
    const statuses = cmp.tokens.map((t) => t.status);
    const marks = {};
    const wordIdx = []; cmp.tokens.forEach((t, i) => { if (t.status !== "punct") wordIdx.push(i); });
    let breaks = 0, missingBreaks = 0, monotone = 0, mispronounced = [];
    const aligned = ref.length === wordIdx.length;
    if (aligned) {
      ref.forEach((w, k) => {
        const i = wordIdx[k], pa = w.PronunciationAssessment || {};
        const acc = pa.AccuracyScore ?? 0;
        statuses[i] = pa.ErrorType === "Omission" ? "miss" : acc >= 80 && pa.ErrorType !== "Mispronunciation" ? "ok" : acc >= 60 ? "partial" : "miss";
        if (statuses[i] !== "ok" && pa.ErrorType !== "Omission") mispronounced.push(Compare.cleanToken(w.Word));
        const brk = pa.Feedback?.Prosody?.Break?.ErrorTypes || [];
        if (brk.includes("UnexpectedBreak")) { breaks++; marks[i] = { sym: "‖", cls: "bad", title: "Pausa fora do lugar antes desta palavra" }; }
        if (brk.includes("MissingBreak")) { missingBreaks++; marks[i] = { sym: "⌃", cls: "miss", title: "Faltou uma pausa aqui (vírgula ou ponto)" }; }
        if ((pa.Feedback?.Prosody?.Intonation?.ErrorTypes || []).includes("Monotone")) monotone++;
      });
    }
    const weighted = (key) => {
      let s = 0, n = 0;
      for (const seg of az.segs) { const v = seg.scores[key]; const c = seg.words.length || 1; if (typeof v === "number") { s += v * c; n += c; } }
      return n ? Math.round(s / n) : null;
    };
    const refCount = wordIdx.length || 1;
    const omitted = aligned ? ref.filter((w) => w.PronunciationAssessment?.ErrorType === "Omission").length : cmp.tokens.filter((t) => t.status === "miss").length;
    return {
      statuses, marks, aligned, breaks, missingBreaks, monotone, mispronounced: [...new Set(mispronounced)].filter(Boolean),
      scores: { pron: weighted("PronScore"), acc: weighted("AccuracyScore"), flu: weighted("FluencyScore"), pros: weighted("ProsodyScore"),
        comp: Math.max(0, Math.round(100 * (1 - omitted / refCount))) },
      cmp,
    };
  }

  async function doReadRecord() {
    const sec = currentSection().sec;
    const text = sec.items.map((p) => p.en).join(" ");
    if (!useAzure() && !SR) { toast("Use o Google Chrome para gravar, ou configure a avaliação da Microsoft."); return; }
    readPlayToken++; stopAudio();
    const btn = $("#btnRecord");
    btn.classList.add("recording"); btn.textContent = "■ Terminei";
    $("#readResult").classList.add("hidden");
    $("#liveTranscript").textContent = "Pode ler o texto inteiro em voz alta. Clique em ■ Terminei no final.";
    const live = (t) => { const w = t.split(/\s+/); $("#liveTranscript").textContent = (w.length > 18 ? "… " : "") + w.slice(-18).join(" "); };
    try {
      let rec, az = null;
      if (useAzure()) {
        rec = await assessReadingAzure(text, live);
        if (rec.err) throw new Error(rec.err);
        az = rec;
      } else {
        rec = await listenLong(live);
        if (rec.error && !rec.text) throw new Error(rec.error);
      }
      lastRecording = rec.audio;
      if (!rec.text) { $("#liveTranscript").textContent = "Não ouvi nada. Verifique o microfone e tente de novo."; return; }
      $("#liveTranscript").textContent = "Analisando a sua leitura…";
      const an = rec.audio ? await analyzeSpeech(rec.audio) : null;
      showReadFeedback(sec, text, rec, an, az ? azureReading(text, az) : null);
    } catch (e) {
      const msg = e.message === "not-allowed" || e.name === "NotAllowedError" ? "O navegador bloqueou o microfone. Clique no cadeado da barra de endereço e permita o microfone."
        : e.message === "network" ? "O reconhecimento de voz do Chrome precisa de internet."
        : "Erro na gravação: " + e.message;
      $("#liveTranscript").textContent = msg;
    } finally {
      recognizing = null;
      btn.classList.remove("recording"); btn.textContent = "● Gravar minha leitura";
    }
  }

  // 3) Feedback.
  function showReadFeedback(sec, text, rec, an, azr) {
    $("#liveTranscript").textContent = "";
    const { lesson } = currentSection();
    const cmp = azr ? azr.cmp : Compare.compare(text, rec.text);
    const statuses = azr ? azr.statuses : cmp.tokens.map((t) => t.status);
    renderReadCard(sec, statuses, azr ? azr.marks : null);

    const refWords = Compare.words(text).length;
    const spoken = Compare.words(rec.text).length;
    const span = an ? an.span : rec.seconds;
    const wpm = span > 1 ? Math.round(spoken / (span / 60)) : 0;
    const modelSec = store.get("modelDur", {})[readKey()] || null;
    const modelWpm = modelSec ? Math.round(refWords / (modelSec / 60)) : null;
    const lo = modelWpm ? Math.round(modelWpm * 0.8) : 120, hi = modelWpm ? Math.round(modelWpm * 1.1) : 165;
    const pauses = an ? an.pauses.length : null;
    const long = an ? an.pauses.filter((p) => p.len >= 1.2).length : null;
    const natural = (text.match(/[,.;:?!]/g) || []).length;
    const acc = cmp.score;
    const score = azr && azr.scores.pron != null ? azr.scores.pron : acc;

    // tiles
    const tile = (v, l, sub) => `<div class="sub"><div class="sub-v">${v}</div><div class="sub-l">${l}</div>${sub ? `<div class="sub-s muted">${sub}</div>` : ""}</div>`;
    let tiles = tile(`${acc}%`, "Palavras lidas certas", `${refWords} palavras no texto`);
    tiles += tile(wpm || "–", "Palavras por minuto", modelWpm ? `modelo: ${modelWpm}` : "bom: 120 a 165");
    if (an) tiles += tile(pauses, "Pausas", `${long} longas · o texto tem ${natural} vírgulas e pontos`);
    tiles += tile(fmtTime(span), "Tempo de leitura", modelSec ? `modelo: ${fmtTime(modelSec)}` : "ouça o modelo para comparar");
    if (azr) {
      const s = azr.scores;
      const row = (v, l) => v == null ? "" : tile(v, l);
      tiles += row(s.pron, "Pronúncia (Microsoft)") + row(s.acc, "Precisão dos sons") + row(s.flu, "Fluência") + row(s.pros, "Entonação e ritmo") + row(s.comp, "Completude");
    }

    // tips, most important first
    const tips = [];
    const missedWords = cmp.missed.filter((w) => !COMMON_WORDS.has(w));
    if (acc < 85) tips.push(`<b>Precisão:</b> ${cmp.tokens.filter((t) => t.status === "miss").length} palavras não foram reconhecidas (em vermelho no texto). Clique nelas para ouvir e treinar.`);
    if (azr && azr.mispronounced.length) tips.push(`<b>Pronúncia:</b> treine estas palavras: ${azr.mispronounced.slice(0, 10).map((w) => `<button class="pill" data-w="${esc(w)}">🔊 ${esc(w)}</button>`).join(" ")}`);
    if (wpm && wpm < lo) tips.push(`<b>Ritmo lento:</b> você leu a ${wpm} palavras por minuto${modelWpm ? ` e o modelo a ${modelWpm}` : ""}. Leia em blocos de sentido (ex.: <i>“that he discovered America | by prophecy”</i>), sem parar palavra por palavra.`);
    else if (wpm > hi) tips.push(`<b>Rápido demais:</b> ${wpm} palavras por minuto${modelWpm ? ` (o modelo leu a ${modelWpm})` : ""}. Diminua um pouco e faça as pausas nas vírgulas e nos pontos.`);
    else if (wpm) tips.push(`<b>Ritmo bom:</b> ${wpm} palavras por minuto${modelWpm ? `, perto do modelo (${modelWpm})` : ""}.`);
    if (an) {
      if (long >= 3) tips.push(`<b>Hesitações:</b> ${long} pausas longas (mais de 1,2 s). Normalmente acontecem antes de uma palavra difícil. Ouça o texto de novo acompanhando a leitura e grave outra vez.`);
      if (pauses > natural * 1.6 + 2) tips.push(`<b>Pausas demais:</b> ${pauses} pausas para ${natural} vírgulas e pontos. Tente juntar as palavras de cada frase e respirar só na pontuação.`);
      else if (pauses < natural * 0.5) tips.push(`<b>Poucas pausas:</b> respire nas vírgulas e nos pontos. Isso deixa a leitura mais clara e natural.`);
      else if (long < 3) tips.push(`<b>Pausas:</b> boa distribuição (${pauses} pausas para ${natural} vírgulas e pontos).`);
    }
    if (azr) {
      if (azr.breaks) tips.push(`<b>Pausas fora do lugar:</b> ${azr.breaks} (marcadas com ‖ no texto).`);
      if (azr.missingBreaks) tips.push(`<b>Faltou pausa:</b> ${azr.missingBreaks} lugares onde a pontuação pedia uma pausa (marcados com ⌃).`);
      if (azr.scores.pros != null && azr.scores.pros < 70) tips.push(`<b>Entonação:</b> a leitura saiu pouco variada${azr.monotone ? " (monótona)" : ""}. Suba a voz nas perguntas de sim/não e desça no fim das afirmações.`);
      if (!azr.aligned) tips.push(`<span class="muted">Não consegui alinhar cada palavra com a avaliação da Microsoft, então as cores do texto vêm da comparação de palavras.</span>`);
    } else tips.push(`<span class="muted">Para ter nota de cada som, da entonação e das pausas fora do lugar, ative a avaliação da Microsoft em Configurações.</span>`);

    // pause map
    const map = an ? `<div class="pause-map" title="Cada barra é um pedacinho da sua leitura; os espaços são pausas">${an.env.map((b) => `<span class="${b.voiced ? "v" : "s"}" style="height:${Math.max(6, Math.round(b.h * 100))}%"></span>`).join("")}</div>
      <div class="muted small">Mapa da sua leitura: barras = voz, espaços = pausas.${long ? ` Pausas longas: ${an.pauses.filter((p) => p.len >= 1.2).map((p) => `${fmtTime(p.at)} (${p.len.toFixed(1)} s)`).join(", ")}.` : ""}</div>` : "";

    let cards = "";
    // only real misreadings go to the flashcards (a reading stopped halfway would flood them)
    const toCards = azr && azr.mispronounced.length ? azr.mispronounced.filter((w) => !COMMON_WORDS.has(w)) : acc >= 60 ? missedWords : [];
    if (false && toCards.length) {
      const added = toCards.slice(0, 6).filter((w) => addCard(w, text.slice(0, 200), ""));
      if (added.length) cards = `<div class="muted small">Enviadas para os flashcards: ${added.map(esc).join(", ")}</div>`;
    }

    const box = $("#readResult");
    box.innerHTML = `<div class="read-head"><div class="score-circle ${score >= 90 ? "great" : score >= settings.pass ? "good" : score >= 50 ? "ok" : "low"}"><span>${score}</span><small>${azr && azr.scores.pron != null ? "pronúncia" : "palavras"}</small></div>
        <div><h4>Feedback da sua leitura</h4><p class="muted small">O texto acima está pintado: verde = certo, amarelo = meio certo, vermelho = não reconhecido.</p></div></div>
      <div class="subscores read-tiles">${tiles}</div>
      ${map}
      <ul class="tips">${tips.map((t) => `<li>${t}</li>`).join("")}</ul>
      ${cards}
      <details class="said"><summary>O que o reconhecimento entendeu</summary><p>${esc(rec.text)}</p></details>
      <div class="controls">
        <button class="btn" id="rdMine">🔁 Ouvir minha leitura</button>
        <button class="btn" id="rdModel">▶ Ouvir o modelo</button>
        <button class="btn record" id="rdAgain">● Gravar de novo</button>
      </div>`;
    box.classList.remove("hidden");
    $$("#readResult .pill").forEach((b) => b.addEventListener("click", () => speak(b.dataset.w, true)));
    $("#rdMine").disabled = !lastRecording;
    $("#rdMine").addEventListener("click", () => { if (lastRecording) { stopAudio(); playBlob(lastRecording); } });
    $("#rdModel").addEventListener("click", () => playReading(false));
    $("#rdAgain").addEventListener("click", () => doReadRecord());

    // save: one attempt per paragraph (so lesson progress counts), plus the reading history
    let off = 0;
    sec.items.forEach((p, j) => {
      const n = readTokens(p.en).length;
      const part = statuses.slice(off, off + n).filter((s) => s !== "punct");
      off += n;
      const ok = part.filter((s) => s === "ok").length + 0.5 * part.filter((s) => s === "partial").length;
      const sc = part.length ? Math.round((100 * ok) / part.length) : 0;
      attempts.push({ t: Date.now(), lesson: lesson.id, sid: sentenceId(lesson.id, pos.section, p, j), target: p.en, said: "", score: sc, missed: [], engine: azr ? "reading-azure" : "reading" });
    });
    saveAttempts();
    const hist = store.get("readings", {}); const key = readSid();
    (hist[key] = hist[key] || []).unshift({ t: Date.now(), score, acc, wpm, pauses, long, span: Math.round(span), modelWpm, ...(azr ? { pron: azr.scores.pron, flu: azr.scores.flu, pros: azr.scores.pros } : {}) });
    hist[key] = hist[key].slice(0, 30); store.set("readings", hist);
    renderLessonList(); renderBoard();
    const chips = $$("#sectionChips .chip");
    box.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderReadBoard(board, lesson, sec) {
    const hist = store.get("readings", {})[readSid()] || [];
    const best = hist.reduce((m, h) => Math.max(m, h.score), 0);
    const chip = $(`#sectionChips .chip[data-i="${pos.section}"] .muted`);
    if (chip) chip.textContent = hist.length ? `${best}%` : "";
    board.innerHTML = `<h4>Suas leituras</h4>
      ${hist.length ? `<div class="board-count"><b>${best}</b> melhor nota</div>
      <div class="bar"><span style="width:${best}%"></span></div>
      <p class="muted small">${hist.length} ${hist.length === 1 ? "leitura gravada" : "leituras gravadas"}. Compare o ritmo e as pausas de uma vez para outra.</p>
      <ol class="board-list read-hist">${hist.slice(0, 12).map((h) => `<li><span class="bt"><b>${h.score}</b> · ${h.wpm} ppm · ${h.pauses ?? "–"} pausas${h.long ? ` (${h.long} longas)` : ""}<br><span class="muted">${new Date(h.t).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })} · ${fmtTime(h.span)}</span></span></li>`).join("")}</ol>`
      : `<p class="muted small">Ouça o texto, depois grave a sua leitura. As suas leituras aparecem aqui, para você ver a evolução.</p>`}`;
    board.classList.remove("hidden");
  }

  // ---- spelling hints for the writing exercise (hover a blank to see the word)
  let hintsUsed = 0;
  function renderWordHints(it) {
    hintsUsed = 0;
    const toks = it.en.split(/\s+/).filter(Boolean);
    $("#wordHints").innerHTML = toks.map((t, i) => {
      const core = t.replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, "");
      const mask = core.replace(/[A-Za-z0-9]/g, "_");
      return `<span class="wh" data-i="${i}" data-c="${esc(Compare.cleanToken(core))}"><span class="mask">${esc(mask || t)}</span><span class="full">${esc(core || t)}</span></span>`;
    }).join("");
    $$("#wordHints .wh").forEach((el) => {
      const peek = () => { if (!el.classList.contains("used") && !el.classList.contains("ok")) { el.classList.add("used"); hintsUsed++; } };
      el.addEventListener("mouseenter", peek);
      el.addEventListener("click", () => { peek(); el.classList.toggle("open"); });
    });
  }
  function updateWordHints() {
    const typed = $("#writeInput").value.split(/\s+/).filter(Boolean).map((t) => Compare.cleanToken(t));
    $$("#wordHints .wh").forEach((el) => el.classList.toggle("ok", typed[+el.dataset.i] === el.dataset.c && !!el.dataset.c));
  }
  $("#writeInput").addEventListener("input", updateWordHints);

  function renderSentenceCard() {
    const it = currentItem();
    writeChecked = false;
    const card = $("#sentenceCard");
    $("#result").classList.add("hidden");
    $("#liveTranscript").textContent = "";
    lastRecording = null;
    if (!it) {
      card.classList.add("empty");
      $("#targetText").innerHTML = `<span class="muted">Nenhuma frase ainda. Adicione a sua acima.</span>`;
      $("#targetPt").textContent = ""; $("#counter").textContent = "";
      return;
    }
    card.classList.remove("empty");
    const { sec } = currentSection();
    card.dataset.mode = sectionMode(sec);
    const best = bestScores()[it.sid];
    const mode = sectionMode(sec);
    $("#readResult").classList.add("hidden");
    $("#btnPrev").classList.toggle("hidden", mode === "read");
    $("#btnNext").classList.toggle("hidden", mode === "read");
    $("#btnPlay").textContent = mode === "read" ? "▶ Ouvir o texto" : "▶ Ouvir";
    if (mode === "read") { renderReadCard(sec); return; }
    const label = mode === "write" ? "Exercício" : mode === "answer" ? "Pergunta" : "Frase";
    $("#counter").innerHTML = `${label} ${pos.index + 1} de ${sec.items.length}${best != null && mode !== "answer" ? ` · melhor nota: <b>${best}</b>` : best != null ? " · respondida ✓" : ""}`;
    card.dataset.mode = mode;
    $(".toggles").classList.toggle("hidden", mode !== "shadow");
    $("#writeBox").classList.toggle("hidden", mode !== "write");
    $("#btnRecord").classList.toggle("hidden", mode === "write");
    $("#btnRecord").textContent = mode === "write" ? "● Gravar a frase" : "● Gravar";
    $("#btnRetry").textContent = mode === "write" ? "● Gravar a frase" : "● Tentar de novo";
    $("#btnPlay").classList.toggle("hidden", mode === "write");
    $("#btnSlow").classList.toggle("hidden", mode === "write");
    $("#saidLabel").textContent = mode === "write" ? "Você escreveu:" : mode === "answer" ? "Sua resposta:" : "Você disse:";

    if (mode === "write") {
      $("#targetText").innerHTML = `<span class="pt-prompt">${esc(it.pt || "")}</span>`;
      $("#targetText").classList.remove("blurred");
      $("#targetPt").classList.add("hidden");
      $("#hint").textContent = "Escreva em inglês e aperte Enter. Depois você ouve a resposta certa.";
      $("#writeInput").value = "";
      renderWordHints(it);
      setTimeout(() => $("#writeInput").focus(), 0);
      return;
    }
    if (mode === "answer") {
      $("#targetText").innerHTML = wordSpans(it.en);
      $("#targetText").classList.remove("blurred");
      $("#targetPt").classList.add("hidden");
      $("#hint").textContent = "Ouça a pergunta e responda falando, com frases completas. Não há resposta certa.";
      const prev = store.get("answers", {})[it.sid];
      if (prev) $("#liveTranscript").innerHTML = `Sua última resposta: <i>${esc(prev)}</i>`;
      bindWordClicks($("#targetText"), it);
      return;
    }
    $("#hint").textContent = "Clique numa palavra para ouvir a pronúncia.";
    $("#targetText").innerHTML = wordSpans(it.en);
    $("#targetText").classList.toggle("blurred", settings.hideText);
    $("#targetPt").textContent = it.pt || "";
    $("#targetPt").classList.toggle("hidden", !settings.showPt || !it.pt);
    $("#toggleShowPt").checked = settings.showPt;
    $("#toggleHideText").checked = settings.hideText;
    bindWordClicks($("#targetText"), it);
  }

  // ---- writing exercise: Portuguese prompt -> learner types English -> compared with the answer key
  function checkWriting(reveal = false) {
    const it = currentItem(); if (!it || currentMode() !== "write") return;
    const typed = $("#writeInput").value.trim();
    if (!typed && !reveal) { toast("Escreva a frase em inglês primeiro."); return; }
    // The answer key sometimes accepts a second version (e.g. "a shot" / "an injection"): keep the closer one.
    let target = it, r = Compare.compare(it.en, typed);
    for (const alt of [].concat(it.alt || [])) {
      const ra = Compare.compare(alt, typed);
      if (ra.score > r.score) { r = ra; target = Object.assign({}, it, { en: alt }); }
    }
    if (reveal && !typed) r.score = 0;
    writeChecked = true;
    $("#btnPlay").classList.remove("hidden"); $("#btnSlow").classList.remove("hidden"); $("#btnRecord").classList.remove("hidden");
    showResult(target, typed || "(sem resposta)", r, { engine: "writing", hints: hintsUsed });
    $$("#wordHints .wh").forEach((el) => el.classList.add("open"));
    if (hintsUsed) $("#resultMissed").insertAdjacentHTML("beforeend", `<div class="muted small">Você usou ${hintsUsed} ${hintsUsed === 1 ? "dica" : "dicas"}.</div>`);
    $("#resultMissed").insertAdjacentHTML("beforeend", `<div class="muted small">Agora grave a frase em voz alta para treinar a pronúncia (● Gravar a frase).</div>`);
    if (it.alt && target === it) toast("Também vale: " + [].concat(it.alt).join(" / "));
    speak(it.en);
  }
  $("#btnCheck").addEventListener("click", () => checkWriting(false));
  $("#btnReveal").addEventListener("click", () => checkWriting(true));
  $("#writeInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (writeChecked) move(1); else checkWriting(false);
    }
  });

  function wordSpans(text, statuses) {
    return text.split(/\s+/).map((w, i) => {
      const cls = statuses ? statuses[i] : "";
      return `<span class="w ${cls}" data-w="${esc(w)}">${esc(w)}</span>`;
    }).join(" ");
  }

  function bindWordClicks(container, it) {
    $$(".w", container).forEach((s) => s.addEventListener("click", () => {
      const w = Compare.cleanToken(s.dataset.w);
      if (!w) return;
      speak(w);
    }));
  }

  // ---------------------------------------------------------------- Microsoft Pronunciation Assessment
  const SDK_URL = "https://cdn.jsdelivr.net/npm/microsoft-cognitiveservices-speech-sdk@1.52.0/distrib/browser/microsoft.cognitiveservices.speech.sdk.bundle-min.js";
  let sdkPromise = null;
  function loadSpeechSDK() {
    if (window.SpeechSDK) return Promise.resolve(window.SpeechSDK);
    return sdkPromise || (sdkPromise = new Promise((resolve, reject) => {
      const sc = document.createElement("script");
      sc.src = SDK_URL;
      sc.onload = () => (window.SpeechSDK ? resolve(window.SpeechSDK) : reject(new Error("SDK da Microsoft não carregou")));
      sc.onerror = () => { sdkPromise = null; reject(new Error("não consegui baixar o SDK da Microsoft (sem internet?)")); };
      document.head.appendChild(sc);
    }));
  }
  const useAzure = () => settings.engine === "azure" && settings.azureKey;

  async function assessWithAzure(text, onInterim) {
    const SDK = await loadSpeechSDK();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    let recorder = null; const chunks = [];
    try { recorder = new MediaRecorder(stream); recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data); recorder.start(); } catch { recorder = null; }

    const speechConfig = SDK.SpeechConfig.fromSubscription(settings.azureKey, settings.azureRegion);
    speechConfig.speechRecognitionLanguage = "en-US";
    const audioConfig = SDK.AudioConfig.fromStreamInput(stream);
    const pa = new SDK.PronunciationAssessmentConfig(text, SDK.PronunciationAssessmentGradingSystem.HundredMark, SDK.PronunciationAssessmentGranularity.Phoneme, true);
    pa.phonemeAlphabet = "IPA";
    pa.nbestPhonemeCount = 3;
    try { pa.enableProsodyAssessment = true; } catch {}
    const rec = new SDK.SpeechRecognizer(speechConfig, audioConfig);
    pa.applyTo(rec);
    rec.recognizing = (_s, e) => onInterim && onInterim(e.result.text);

    let result;
    try {
      result = await new Promise((res, rej) => rec.recognizeOnceAsync(res, rej));
    } finally {
      try { rec.close(); } catch {}
    }
    const audio = await new Promise((res) => {
      if (!recorder || recorder.state === "inactive") return res(chunks.length ? new Blob(chunks) : null);
      recorder.onstop = () => res(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
      recorder.stop();
    });
    stream.getTracks().forEach((t) => t.stop());

    if (result.reason === SDK.ResultReason.NoMatch) return { heard: false, audio };
    if (result.reason === SDK.ResultReason.Canceled) {
      const d = SDK.CancellationDetails.fromResult(result);
      throw new Error(/401|auth/i.test(d.errorDetails || "") ? "chave ou região do Azure inválida" : (d.errorDetails || "cancelado"));
    }
    const json = JSON.parse(result.properties.getProperty(SDK.PropertyId.SpeechServiceResponse_JsonResult));
    const nb = (json.NBest || [])[0];
    if (!nb) return { heard: false, audio };
    return { heard: true, audio, text: result.text, scores: nb.PronunciationAssessment || {}, words: nb.Words || [] };
  }

  // Turn the Azure word list into the same shape the Chrome comparison produces.
  function azureToResult(target, az) {
    const status = (w) => {
      const e = w.PronunciationAssessment?.ErrorType;
      const acc = w.PronunciationAssessment?.AccuracyScore ?? 0;
      if (e === "Omission") return "miss";
      if (acc >= 80 && e !== "Mispronunciation") return "ok";
      if (acc >= 60) return "partial";
      return "miss";
    };
    const refWords = az.words.filter((w) => w.PronunciationAssessment?.ErrorType !== "Insertion");
    const tokens = target.split(/\s+/);
    const cleanTokens = tokens.filter((t) => Compare.cleanToken(t));
    let display, details = [];
    if (refWords.length === cleanTokens.length) {
      let k = 0;
      display = tokens.map((t) => {
        if (!Compare.cleanToken(t)) return { text: t, status: "punct" };
        const w = refWords[k++];
        details.push(w);
        return { text: t, status: status(w), word: Compare.cleanToken(t), detail: details.length - 1 };
      });
    } else {
      display = refWords.map((w) => { details.push(w); return { text: w.Word, status: status(w), word: w.Word.toLowerCase(), detail: details.length - 1 }; });
    }
    const missed = [];
    display.forEach((t) => { if ((t.status === "miss" || t.status === "partial") && t.word && !missed.includes(t.word)) missed.push(t.word); });
    const said = az.words.filter((w) => w.PronunciationAssessment?.ErrorType !== "Omission")
      .map((w) => ({ text: w.Word, status: w.PronunciationAssessment?.ErrorType === "Insertion" ? "extra" : "ok" }));
    return { score: Math.round(az.scores.PronScore ?? az.scores.AccuracyScore ?? 0), tokens: display, said, missed, details, scores: az.scores };
  }

  async function doRecord() {
    if (recognizing) { recognizing.stop(); return; }
    if (currentMode() === "read") return doReadRecord();
    let it = currentItem();
    if (!it) return;
    if (currentMode() === "write") {
      if (!writeChecked) { toast("Primeiro escreva e verifique a frase. Depois você grava."); return; }
      it = Object.assign({}, it, { sid: it.sid + "~say" });
    }
    if (!useAzure() && !SR) { toast("Use o Google Chrome para gravar, ou configure a avaliação da Microsoft."); return; }
    stopAudio();
    const btn = $("#btnRecord");
    btn.classList.add("recording"); btn.textContent = "■ Parar";
    $("#liveTranscript").textContent = "Pode falar…";
    $("#result").classList.add("hidden");
    try {
      if (currentMode() === "answer") {
        if (!SR) throw new Error("use o Google Chrome para responder falando");
        const { alternatives, audio, heard } = await listen((t) => { $("#liveTranscript").textContent = t; }, true);
        lastRecording = audio;
        if (!heard) { $("#liveTranscript").textContent = "Não ouvi nada. Verifique o microfone e tente de novo."; return; }
        showAnswer(it, alternatives[0]);
      } else if (useAzure()) {
        recognizing = { stop: () => {} };
        $("#liveTranscript").textContent = "Pode falar… (avaliação da Microsoft)";
        const az = await assessWithAzure(it.en, (t) => { $("#liveTranscript").textContent = t; });
        lastRecording = az.audio;
        if (!az.heard) { $("#liveTranscript").textContent = "Não ouvi nada. Verifique o microfone e tente de novo."; return; }
        showResult(it, az.text, azureToResult(it.en, az), { engine: "azure" });
      } else {
        const { alternatives, audio, heard, confidence } = await listen((t) => { $("#liveTranscript").textContent = t; });
        lastRecording = audio;
        if (!heard) { $("#liveTranscript").textContent = "Não ouvi nada. Verifique o microfone e tente de novo."; return; }
        // Strict mode: the recognizer's first guess, exactly as it heard it.
        // Lenient mode: the guess that best matches the target sentence.
        const pick = settings.strict ? { text: alternatives[0], result: Compare.compare(it.en, alternatives[0]) } : Compare.bestAlternative(it.en, alternatives);
        showResult(it, pick.text, pick.result, { engine: settings.strict ? "chrome-strict" : "chrome", confidence });
      }
    } catch (e) {
      const msg = e.message === "not-allowed" || e.name === "NotAllowedError" ? "O navegador bloqueou o microfone. Clique no cadeado da barra de endereço e permita o microfone."
        : e.message === "network" ? "O reconhecimento de voz do Chrome precisa de internet."
        : "Erro na avaliação: " + e.message;
      $("#liveTranscript").textContent = msg;
    } finally {
      recognizing = null;
      btn.classList.remove("recording"); btn.textContent = currentMode() === "write" ? "● Gravar a frase" : "● Gravar";
    }
  }

  function showResult(it, said, r, meta = {}) {
    $("#liveTranscript").textContent = "";
    const statuses = r.tokens.map((t) => t.status);
    const isAzure = meta.engine === "azure";
    $("#resultTarget").innerHTML = isAzure
      ? r.tokens.map((t) => `<span class="w ${t.status}" ${t.detail != null ? `data-detail="${t.detail}"` : ""} data-w="${esc(t.text)}">${esc(t.text)}</span>`).join(" ")
      : wordSpans(it.en, statuses);
    if (isAzure) {
      $$("#resultTarget .w").forEach((s) => s.addEventListener("click", () => showPhonemes(r.details[+s.dataset.detail], s.dataset.w)));
      const firstBad = r.tokens.find((t) => t.status !== "ok" && t.detail != null);
      if (firstBad) showPhonemes(r.details[firstBad.detail], firstBad.text); else $("#phonemeDetail").classList.add("hidden");
    } else {
      bindWordClicks($("#resultTarget"), it);
      $("#phonemeDetail").classList.add("hidden");
    }
    $("#resultSaid").innerHTML = r.said.length ? r.said.map((x) => `<span class="${x.status === "extra" ? "extra" : ""}">${esc(x.text)}</span>`).join(" ") : "<i>(nada)</i>";

    const circle = $("#scoreCircle");
    circle.innerHTML = `<span>${r.score}</span><small>${isAzure ? "pronúncia" : meta.engine === "writing" ? "escrita" : "palavras"}</small>`;
    circle.className = "score-circle " + (r.score >= 90 ? "great" : r.score >= settings.pass ? "good" : r.score >= 50 ? "ok" : "low");

    // sub-scores (Microsoft) or recognizer confidence (Chrome)
    const sub = $("#subScores");
    if (isAzure) {
      const sc = r.scores;
      const row = (label, v) => v == null ? "" : `<div class="sub"><div class="sub-v">${Math.round(v)}</div><div class="sub-l">${label}</div></div>`;
      sub.innerHTML = row("Precisão dos sons", sc.AccuracyScore) + row("Fluência", sc.FluencyScore) + row("Completude", sc.CompletenessScore) + row("Entonação", sc.ProsodyScore);
      sub.classList.remove("hidden");
    } else if (meta.confidence != null) {
      const c = Math.round(meta.confidence * 100);
      sub.innerHTML = `<div class="muted small">Certeza do reconhecimento: <b>${c}%</b>${c < 70 ? " · o Chrome ficou em dúvida sobre o que ouviu, então vale repetir com mais clareza." : ""}${meta.engine === "chrome-strict" ? " · modo rigoroso" : ""}</div>`;
      sub.classList.remove("hidden");
    } else sub.classList.add("hidden");

    let missedHtml = "";
    if (r.missed.length) {
      missedHtml = `Para treinar: ${r.missed.map((w) => `<button class="pill" data-w="${esc(w)}">🔊 ${esc(w)}</button>`).join(" ")}`;
      if (false) {
        const added = r.missed.filter((w) => !COMMON_WORDS.has(w) && addCard(w, it.en, it.pt));
        if (added.length) missedHtml += `<div class="muted small">Enviadas para os flashcards: ${added.map(esc).join(", ")}</div>`;
      }
    } else missedHtml = r.score >= 95 ? "Perfeito! 🎉" : "";
    $("#resultMissed").innerHTML = missedHtml;
    $$("#resultMissed .pill").forEach((b) => b.addEventListener("click", () => speak(b.dataset.w, true)));

    $("#btnMine").disabled = $("#btnCompare").disabled = !lastRecording;
    $("#result").classList.remove("hidden");

    const attempt = { t: Date.now(), lesson: it.lesson.id, sid: it.sid, target: it.en, said, score: r.score, missed: r.missed, engine: meta.engine };
    if (isAzure) attempt.scores = r.scores;
    if (meta.hints) attempt.hints = meta.hints;
    attempts.push(attempt);
    saveAttempts();
    renderLessonList();
    const { sec } = currentSection();
    const best = bestScores()[it.sid];
    const isSay = it.sid.endsWith("~say");
    $("#counter").innerHTML = `${currentMode() === "write" ? "Exercício" : "Frase"} ${pos.index + 1} de ${sec.items.length} · melhor nota${isSay ? " na pronúncia" : ""}: <b>${best}</b>`;
    renderBoard();
  }

  // Free answer to a conversation question: show the transcript, keep it, no score.
  function showAnswer(it, text) {
    $("#liveTranscript").textContent = "";
    const answers = store.get("answers", {}); answers[it.sid] = text; store.set("answers", answers);
    $("#resultTarget").innerHTML = `<span class="answer-text">${esc(text)}</span>`;
    $("#resultSaid").textContent = "";
    $("#saidLabel").textContent = "Leia o que o app entendeu. Se saiu diferente do que você quis dizer, tente de novo com calma.";
    const circle = $("#scoreCircle");
    circle.innerHTML = `<span>✓</span><small>respondida</small>`;
    circle.className = "score-circle great";
    $("#subScores").classList.add("hidden"); $("#phonemeDetail").classList.add("hidden");
    $("#resultMissed").innerHTML = "";
    $("#btnMine").disabled = $("#btnCompare").disabled = !lastRecording;
    $("#result").classList.remove("hidden");
    attempts.push({ t: Date.now(), lesson: it.lesson.id, sid: it.sid, target: it.en, said: text, score: 100, missed: [], engine: "answer" });
    saveAttempts(); renderLessonList(); renderBoard();
  }

  // Phoneme breakdown of one word (Microsoft engine).
  function showPhonemes(w, label) {
    const box = $("#phonemeDetail");
    if (!w || !w.Phonemes || !w.Phonemes.length) { box.classList.add("hidden"); return; }
    const acc = Math.round(w.PronunciationAssessment?.AccuracyScore ?? 0);
    const err = w.PronunciationAssessment?.ErrorType;
    const cls = (v) => (v >= 80 ? "ok" : v >= 60 ? "partial" : "miss");
    const items = w.Phonemes.map((ph) => {
      const v = Math.round(ph.PronunciationAssessment?.AccuracyScore ?? 0);
      const heard = ph.PronunciationAssessment?.NBestPhonemes?.[0]?.Phoneme;
      const swap = heard && heard !== ph.Phoneme && v < 80 ? `<div class="ph-heard">soou /${esc(heard)}/</div>` : "";
      return `<div class="ph ${cls(v)}"><div class="ph-sym">/${esc(ph.Phoneme)}/</div><div class="ph-v">${v}</div>${swap}</div>`;
    }).join("");
    box.innerHTML = `<div class="ph-head"><b>${esc(label)}</b> · ${acc}/100${err === "Omission" ? " · palavra não dita" : err === "Mispronunciation" ? " · pronúncia diferente" : ""} <button class="link" id="phSpeak">🔊 ouvir devagar</button></div><div class="ph-row">${items}</div><div class="muted small">Toque em outra palavra para ver os sons dela.</div>`;
    $("#phSpeak").onclick = () => speak(label.replace(/[^\w'’ -]/g, ""), true);
    box.classList.remove("hidden");
  }

  function move(delta) {
    const { lesson, sec } = currentSection();
    let i = pos.index + delta;
    if (i >= sec.items.length) {
      if (pos.section < lesson.sections.length - 1) { pos.section++; pos.index = 0; savePos(); return renderShadowing(); }
      i = sec.items.length - 1;
    }
    if (i < 0) {
      if (pos.section > 0) { pos.section--; pos.index = lesson.sections[pos.section].items.length - 1; savePos(); return renderShadowing(); }
      i = 0;
    }
    pos.index = i; savePos(); stopAudio(); renderSentence();
  }

  $("#btnPlay").addEventListener("click", () => { if (currentMode() === "read") return playReading(false); const it = currentItem(); it && speak(it.en); });
  $("#btnSlow").addEventListener("click", () => { if (currentMode() === "read") return playReading(true); const it = currentItem(); it && speak(it.en, true); });
  $("#btnRecord").addEventListener("click", doRecord);
  $("#btnRetry").addEventListener("click", doRecord);
  $("#btnPrev").addEventListener("click", () => move(-1));
  $("#btnNext").addEventListener("click", () => move(1));
  $("#btnMine").addEventListener("click", () => { if (lastRecording) { stopAudio(); playBlob(lastRecording); } });
  $("#btnCompare").addEventListener("click", async () => {
    const it = currentItem(); if (!it || !lastRecording) return;
    await speak(it.en);
    await new Promise((r) => setTimeout(r, 400));
    await playBlob(lastRecording);
  });
  $("#toggleShowPt").addEventListener("change", (e) => { settings.showPt = e.target.checked; saveSettingsObj(); renderSentence(); });
  $("#toggleHideText").addEventListener("change", (e) => { settings.hideText = e.target.checked; saveSettingsObj(); renderSentence(); });

  document.addEventListener("keydown", (e) => {
    if (!$("#tab-shadowing").classList.contains("active")) return;
    if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
    if (e.code === "Space") { e.preventDefault(); $("#btnPlay").click(); }
    else if (e.key === "s" || e.key === "S") $("#btnSlow").click();
    else if (e.key === "r" || e.key === "R") doRecord();
    else if (e.key === "ArrowRight") move(1);
    else if (e.key === "ArrowLeft") move(-1);
  });

  // custom sentences
  function renderCustomList() {
    const items = store.get("custom", []);
    $("#customList").innerHTML = items.map((it) => `<li><span>${esc(it.en)}</span> <span class="muted">${esc(it.pt || "")}</span> <button class="link" data-id="${it.id}">remover</button></li>`).join("");
    $$("#customList .link").forEach((b) => b.addEventListener("click", () => {
      store.set("custom", store.get("custom", []).filter((x) => x.id !== b.dataset.id));
      pos.index = 0; renderShadowing();
    }));
  }
  $("#customAdd").addEventListener("click", () => {
    const en = $("#customEn").value.trim();
    if (!en) return toast("Escreva a frase em inglês.");
    const items = store.get("custom", []);
    items.push({ id: "c" + Date.now(), en, pt: $("#customPt").value.trim() });
    store.set("custom", items);
    $("#customEn").value = $("#customPt").value = "";
    pos.index = items.length - 1; savePos();
    renderShadowing();
    toast("Frase adicionada!");
  });

  // ================================================================= FLASHCARDS
  const INTERVALS = [0, 0, 1, 3, 7, 16, 35]; // days, by box (1..6)
  // Tiny words still count in "Meu Progresso", but don't become flashcards automatically.
  const COMMON_WORDS = new Set("a an the i i'm me my you you're your he he's his she she's her it it's its we we're our they they're their is am are was were be and or but of in on at that this".split(" "));

  function addCard(front, example = "", examplePt = "", back) {
    const f = front.trim().toLowerCase();
    if (!f || cards.some((c) => c.front.toLowerCase() === f)) return false;
    cards.push({
      id: "k" + Date.now() + Math.random().toString(36).slice(2, 6),
      front: front.trim(), back: back ?? (glossary[f] || ""), example, examplePt,
      box: 1, due: Date.now(), created: Date.now(), lapses: 0, reviews: 0,
    });
    saveCards();
    return true;
  }

  // The deck is made only of the "Verbs and Grammar" lists of the book lessons, with the book's translations.
  function verbLessons() { return packLessons().filter((l) => (l.verbs || []).length); }
  function syncVerbCards() {
    const have = new Map(cards.filter((c) => c.source === "verbs").map((c) => [c.id, c]));
    let order = 0, changed = false;
    for (const l of verbLessons()) for (const v of l.verbs) {
      const id = `v:${l.id}:${v.forms}`;
      const c = have.get(id);
      if (c) {
        if (c.back !== v.pt || c.front !== v.forms || c.order !== order) { c.back = v.pt; c.front = v.forms; c.order = order; changed = true; }
      } else {
        cards.push({ id, source: "verbs", lesson: l.id, lessonLabel: `Lesson ${l.number} · ${l.title}`, order, front: v.forms, back: v.pt,
          example: "", examplePt: "", box: 1, due: Date.now(), created: Date.now(), lapses: 0, reviews: 0 });
        changed = true;
      }
      order++;
    }
    if (changed) saveCards();
  }
  const deck = () => cards.filter((c) => c.source === "verbs" && (!settings.fcLesson || settings.fcLesson === "all" || c.lesson === settings.fcLesson));
  const dueCards = () => deck().filter((c) => c.due <= Date.now()).sort((a, b) => a.due - b.due || a.order - b.order);

  function updateDueBadge() {
    const n = dueCards().length;
    const b = $("#dueBadge");
    b.textContent = n; b.classList.toggle("hidden", !n);
  }

  let fcFlipped = false;
  function renderFlashcards() {
    syncVerbCards();
    const sel = $("#fcLesson");
    const lessons = verbLessons();
    sel.innerHTML = `<option value="all">Todas as lições</option>` + lessons.map((l) => `<option value="${esc(l.id)}">Lesson ${esc(l.number)} · ${esc(l.title)} (${l.verbs.length})</option>`).join("");
    if (settings.fcLesson && !lessons.some((l) => l.id === settings.fcLesson)) settings.fcLesson = "all";
    sel.value = settings.fcLesson || "all";
    const all = deck();
    const due = dueCards();
    $("#fcStats").textContent = `${due.length} para revisar hoje · ${all.length} no total`;
    $("#fcCount").textContent = all.length;
    const box = $("#fcReview");
    if (!all.length) {
      box.innerHTML = `<p class="muted">Os cartões são os verbos da seção <b>Verbs and Grammar</b> de cada lição do livro. Importe o arquivo das lições em Configurações → Lições do livro e eles aparecem aqui.</p>`;
    } else if (!due.length) {
      const next = all.reduce((m, c) => Math.min(m, c.due), Infinity);
      box.innerHTML = `<p class="big">✅ Tudo revisado por hoje!</p><p class="muted">Próxima revisão: ${new Date(next).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}</p>`;
    } else {
      const c = due[0];
      box.innerHTML = `
        <div class="muted small fc-lesson">${esc(c.lessonLabel || "")} · Verbs and Grammar</div>
        <div class="fc-front">${esc(c.front)} <button class="btn small" id="fcSpeak">🔊</button> <button class="btn small" id="fcSpeakSlow">🐢</button></div>
        ${c.example ? `<div class="fc-example">“${esc(c.example)}” <button class="link" id="fcSpeakEx">🔊 ouvir frase</button></div>` : ""}
        <div id="fcBack" class="${fcFlipped ? "" : "hidden"}">
          <hr>
          ${c.back ? `<div class="fc-back">${esc(c.back)}</div>` : `<div class="muted">Sem tradução ainda. Escreva o significado:</div>`}
          <input id="fcEditBack" type="hidden" value="${esc(c.back)}">
          ${c.examplePt ? `<div class="muted">${esc(c.examplePt)}</div>` : ""}
          <div class="controls">
            <button class="btn danger" id="fcWrong">✗ Errei</button>
            <button class="btn" id="fcHard">≈ Difícil</button>
            <button class="btn primary" id="fcRight">✓ Acertei</button>
          </div>
        </div>
        ${fcFlipped ? "" : `<div class="controls"><button class="btn primary" id="fcFlip">Mostrar resposta</button></div>`}
        <p class="muted small">Caixa ${c.box} de 6 · fale a palavra em voz alta antes de virar.</p>`;
      const sayForms = c.front.replace(/\s*\/\s*/g, ", ");
      $("#fcSpeak").onclick = () => speak(sayForms);
      $("#fcSpeakSlow").onclick = () => speak(sayForms, true);
      if ($("#fcSpeakEx")) $("#fcSpeakEx").onclick = () => speak(c.example);
      if ($("#fcFlip")) $("#fcFlip").onclick = () => { fcFlipped = true; renderFlashcards(); };
      if (fcFlipped) {
        const grade = (g) => {
          const nb = $("#fcEditBack").value.trim();
          if (nb !== c.back) c.back = nb;
          c.reviews++;
          if (g === "wrong") { c.box = 1; c.lapses++; c.due = Date.now() + 60 * 1000; }
          else if (g === "hard") { c.due = Date.now() + Math.max(INTERVALS[c.box], 0.5) * DAY; }
          else { c.box = Math.min(6, c.box + 1); c.due = Date.now() + INTERVALS[c.box] * DAY + (INTERVALS[c.box] ? 0 : 10 * 60 * 1000); }
          fcFlipped = false; saveCards(); renderFlashcards();
        };
        $("#fcWrong").onclick = () => grade("wrong");
        $("#fcHard").onclick = () => grade("hard");
        $("#fcRight").onclick = () => grade("right");
      }
    }
    renderCardTable();
  }

  function renderCardTable() {
    const rows = [...deck()].sort((a, b) => a.order - b.order);
    $("#fcTable").innerHTML = `<tr><th>Inglês</th><th>Português (do livro)</th><th>Caixa</th></tr>` + rows.map((c) =>
      `<tr><td><b>${esc(c.front)}</b><div class="muted small">${esc(c.lessonLabel || "")}</div></td><td>${esc(c.back)}</td><td>${c.box}</td></tr>`).join("");
    $$("#fcTable .inline-edit").forEach((inp) => inp.addEventListener("change", () => {
      const c = cards.find((x) => x.id === inp.dataset.id); if (c) { c.back = inp.value.trim(); saveCards(); }
    }));
    $$("#fcTable [data-del]").forEach((b) => b.addEventListener("click", () => {
      cards = cards.filter((x) => x.id !== b.dataset.del); saveCards(); renderFlashcards();
    }));
  }

  $("#fcLesson").addEventListener("change", (e) => { settings.fcLesson = e.target.value; saveSettingsObj(); fcFlipped = false; renderFlashcards(); updateDueBadge(); });
  $("#fcNewAdd") && $("#fcNewAdd").addEventListener("click", () => {
    const f = $("#fcNewFront").value.trim();
    if (!f) return toast("Escreva a palavra em inglês.");
    if (!addCard(f, $("#fcNewExample").value.trim(), "", $("#fcNewBack").value.trim())) return toast("Esse cartão já existe.");
    $("#fcNewFront").value = $("#fcNewBack").value = $("#fcNewExample").value = "";
    toast("Cartão criado!"); renderFlashcards();
  });

  // ================================================================= PROGRESS
  function renderProgress() {
    const now = Date.now();
    const avg = (arr) => arr.length ? Math.round(arr.reduce((s, a) => s + a.score, 0) / arr.length) : null;
    const last7 = attempts.filter((a) => a.t > now - 7 * DAY);
    const prev7 = attempts.filter((a) => a.t <= now - 7 * DAY && a.t > now - 14 * DAY);
    const days = new Set(attempts.map((a) => dayKey(a.t)));
    let streak = 0; for (let d = new Date(); days.has(dayKey(d)); d.setDate(d.getDate() - 1)) streak++;
    if (!streak) { const y = new Date(); y.setDate(y.getDate() - 1); for (; days.has(dayKey(y)); y.setDate(y.getDate() - 1)) streak++; }
    const mastered = Object.values(bestScores()).filter((s) => s >= settings.pass).length;
    const a7 = avg(last7), p7 = avg(prev7);
    const trend = a7 != null && p7 != null ? (a7 - p7 >= 0 ? `<span class="up">▲ ${a7 - p7}</span>` : `<span class="down">▼ ${p7 - a7}</span>`) + " vs semana anterior" : "";

    const tiles = [
      ["Gravações", attempts.length, ""],
      ["Frases dominadas", mastered, `nota ≥ ${settings.pass}%`],
      ["Média (7 dias)", a7 != null ? a7 + "%" : "–", trend],
      ["Dias seguidos", streak, streak ? "🔥" : "pratique hoje!"],
      ["Cartões para revisar", dueCards().length, `${cards.length} no total`],
    ];
    $("#statTiles").innerHTML = tiles.map(([l, v, s]) => `<div class="tile"><div class="tile-v">${v}</div><div class="tile-l">${l}</div><div class="tile-s muted">${s}</div></div>`).join("");

    renderChart();

    // most missed words: misses / times the word appeared in an attempted target
    const missCount = {}, seenCount = {};
    for (const a of attempts) {
      const seen = new Set(a.target.split(/\s+/).map(Compare.cleanToken).filter(Boolean));
      seen.forEach((w) => (seenCount[w] = (seenCount[w] || 0) + 1));
      (a.missed || []).forEach((w) => (missCount[w] = (missCount[w] || 0) + 1));
    }
    const ranking = Object.entries(missCount).sort((a, b) => b[1] - a[1] || (b[1] / seenCount[b[0]]) - (a[1] / seenCount[a[0]])).slice(0, 15);
    $("#missedTable").innerHTML = ranking.length
      ? `<tr><th>Palavra</th><th>Erros</th><th>Taxa</th><th></th></tr>` + ranking.map(([w, n]) =>
          `<tr><td><b>${esc(w)}</b></td><td>${n}</td><td>${Math.round((n / (seenCount[w] || n)) * 100)}%</td><td><button class="link" data-say="${esc(w)}">🔊</button></td></tr>`).join("")
      : `<tr><td class="muted">Ainda sem dados. Grave algumas frases no Shadowing.</td></tr>`;
    $$("#missedTable [data-say]").forEach((b) => b.addEventListener("click", () => speak(b.dataset.say, true)));

    const best = bestScores();
    $("#lessonTable").innerHTML = `<tr><th>Lição</th><th>Dominadas</th><th>Melhor média</th></tr>` + allLessons().map((l) => {
      const sents = lessonSentences(l);
      const p = lessonProgress(l, best);
      const scored = sents.filter((s) => best[s.sid] != null);
      const m = scored.length ? Math.round(scored.reduce((s, x) => s + best[x.sid], 0) / scored.length) + "%" : "–";
      return `<tr><td>${esc(l.number)}. ${esc(l.title)}</td><td>${p.done}/${p.total}</td><td>${m}</td></tr>`;
    }).join("");
  }

  function renderChart() {
    const byDay = {};
    for (const a of attempts) (byDay[dayKey(a.t)] ||= []).push(a.score);
    const pts = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(); d.setDate(d.getDate() - i);
      const k = dayKey(d), arr = byDay[k];
      pts.push({ k, label: `${d.getDate()}/${d.getMonth() + 1}`, v: arr ? arr.reduce((s, x) => s + x, 0) / arr.length : null, n: arr ? arr.length : 0 });
    }
    if (!pts.some((p) => p.v != null)) { $("#scoreChart").innerHTML = `<p class="muted">O gráfico aparece depois das primeiras gravações.</p>`; return; }
    const W = 640, H = 200, L = 34, R = 22, T = 10, B = 26;
    const x = (i) => L + (i * (W - L - R)) / (pts.length - 1);
    const y = (v) => T + (1 - v / 100) * (H - T - B);
    let grid = "";
    for (const g of [0, 50, 80, 100]) grid += `<line x1="${L}" x2="${W - R}" y1="${y(g)}" y2="${y(g)}" class="grid"/><text x="${L - 6}" y="${y(g) + 4}" class="axis" text-anchor="end">${g}</text>`;
    let path = "", dots = "", started = false;
    pts.forEach((p, i) => {
      if (p.v == null) return;
      path += `${started ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)} `; started = true;
      dots += `<circle cx="${x(i)}" cy="${y(p.v)}" r="4" class="dot"><title>${p.label}: ${Math.round(p.v)}% (${p.n} gravações)</title></circle>`;
    });
    let labels = "";
    pts.forEach((p, i) => { if (i % 5 === 4 || i === 0) labels += `<text x="${x(i)}" y="${H - 6}" class="axis" text-anchor="middle">${p.label}</text>`; });
    $("#scoreChart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Pontuação média por dia">${grid}<path d="${path}" class="line"/>${dots}${labels}</svg>`;
  }

  // ================================================================= SETTINGS
  function fillVoiceSelect(list) {
    const sel = $("#setVoice");
    const all = [...list];
    if (!all.some((v) => v.id === settings.voiceId)) all.unshift({ id: settings.voiceId, name: settings.voiceName || settings.voiceId });
    sel.innerHTML = all.map((v) => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join("");
    sel.value = settings.voiceId;
  }

  async function refreshCacheInfo() {
    const n = await audioDB.count().catch(() => 0);
    const el = $("#cacheInfo"); if (el) el.textContent = `${n} áudio(s) guardado(s) neste navegador.`;
  }

  function renderSettings() {
    $("#setKey").value = settings.apiKey;
    fillVoiceSelect(store.get("voices", PRESET_VOICES));
    $("#setModel").value = settings.model;
    $("#setSlow").value = String(settings.slow);
    $("#setAutoAdd").checked = settings.autoAdd;
    $("#setPass").value = String(settings.pass);
    $$('input[name="engine"]').forEach((r) => (r.checked = r.value === settings.engine));
    $("#setStrict").checked = settings.strict;
    $("#setAzureKey").value = settings.azureKey;
    $("#setAzureRegion").value = settings.azureRegion;
    $("#azureFields").classList.toggle("dim", settings.engine !== "azure");
    renderPackList();
    refreshCacheInfo();
  }

  function renderPackList() {
    const packs = store.get("packs", []);
    $("#packList").innerHTML = packs.length
      ? packs.map((p, i) => {
          const n = (p.lessons || []).reduce((a, l) => a + l.sections.reduce((b, sc) => b + sc.items.length, 0), 0);
          return `<div class="pack"><div><b>${esc(p.name)}</b><div class="muted small">${(p.lessons || []).length} lições · ${n} itens</div></div><button class="link" data-rm="${i}">remover</button></div>`;
        }).join("")
      : `<p class="muted small">Nenhum arquivo importado.</p>`;
    $$("#packList [data-rm]").forEach((b) => b.addEventListener("click", () => {
      if (!confirm("Remover estas lições do app? Seu progresso nelas continua salvo.")) return;
      const packs2 = store.get("packs", []); packs2.splice(+b.dataset.rm, 1); store.set("packs", packs2);
      rebuildGlossary(); renderPackList();
      if (!allLessons().some((l) => l.id === pos.lesson)) { pos = { lesson: allLessons()[0].id, section: 0, index: 0 }; savePos(); }
    }));
  }

  $("#importPack").addEventListener("change", async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (d.type !== "lesson-pack" || !Array.isArray(d.lessons) || !d.lessons.length) throw new Error("este arquivo não é um pacote de lições");
      for (const l of d.lessons) if (!l.id || !Array.isArray(l.sections)) throw new Error("lição sem id ou seções");
      const packs = store.get("packs", []).filter((p) => p.name !== d.name);
      packs.unshift({ name: d.name || f.name, lessons: d.lessons });
      store.set("packs", packs);
      rebuildGlossary(); syncVerbCards();
      pos = { lesson: d.lessons[0].id, section: 0, index: 0 }; savePos();
      renderPackList();
      toast(`${d.lessons.length} lições importadas! Elas aparecem no topo da aba Shadowing.`, 5000);
    } catch (err) { toast("Não consegui importar: " + esc(err.message), 6000); }
    e.target.value = "";
  });

  $$('input[name="engine"]').forEach((r) => r.addEventListener("change", () => $("#azureFields").classList.toggle("dim", r.value !== "azure" || !r.checked)));
  $("#saveEngine").addEventListener("click", () => {
    const eng = $$('input[name="engine"]').find((r) => r.checked)?.value || "chrome";
    settings.engine = eng;
    settings.strict = $("#setStrict").checked;
    settings.azureKey = $("#setAzureKey").value.trim();
    settings.azureRegion = $("#setAzureRegion").value;
    saveSettingsObj();
    if (eng === "azure" && !settings.azureKey) toast("Cole a chave do Azure para usar a avaliação da Microsoft. Até lá, o app usa o Chrome.", 6000);
    else toast("Salvo.");
    if (eng === "azure") loadSpeechSDK().catch((e2) => toast(esc(e2.message)));
  });

  function readSettingsForm() {
    settings.apiKey = $("#setKey").value.trim();
    settings.voiceId = $("#setVoice").value;
    settings.voiceName = $("#setVoice").selectedOptions[0]?.textContent;
    settings.model = $("#setModel").value;
    settings.slow = Number($("#setSlow").value);
    settings.autoAdd = $("#setAutoAdd").checked;
    settings.pass = Number($("#setPass").value);
    warnedEleven = false;
    saveSettingsObj();
  }

  $("#saveSettings").addEventListener("click", () => { readSettingsForm(); toast("Configurações salvas."); });
  $("#setAutoAdd").addEventListener("change", readSettingsForm);
  $("#setPass").addEventListener("change", readSettingsForm);
  $("#testVoice").addEventListener("click", () => { readSettingsForm(); speak("Hi Tiago! This is how I sound. Let's practice together."); });
  $("#loadVoices").addEventListener("click", async () => {
    const key = $("#setKey").value.trim();
    if (!key) return toast("Cole sua chave da ElevenLabs primeiro.");
    try {
      const r = await fetch("https://api.elevenlabs.io/v1/voices", { headers: { "xi-api-key": key } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      const list = (j.voices || []).map((v) => ({ id: v.voice_id, name: `${v.name}${v.labels?.accent ? " (" + v.labels.accent + ")" : ""}` }));
      if (!list.length) throw new Error("nenhuma voz");
      store.set("voices", list); fillVoiceSelect(list);
      toast(`${list.length} vozes carregadas.`);
    } catch (e) { toast("Não consegui carregar as vozes: " + esc(e.message)); }
  });
  $("#clearCache").addEventListener("click", async () => {
    if (!confirm("Apagar todos os áudios guardados? Eles serão gerados de novo (gastando créditos) quando você ouvir.")) return;
    await audioDB.clear(); refreshCacheInfo(); toast("Áudios apagados.");
  });

  $("#exportData").addEventListener("click", () => {
    const data = { app: "english-shadowing", version: 1, exported: new Date().toISOString(), attempts, cards, custom: store.get("custom", []), pos };
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    a.download = `english-shadowing-backup-${dayKey(Date.now())}.json`;
    a.click();
  });
  $("#importData").addEventListener("change", async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (d.app !== "english-shadowing") throw new Error("arquivo não reconhecido");
      attempts = d.attempts || []; cards = d.cards || [];
      store.set("custom", d.custom || []); if (d.pos) pos = d.pos;
      saveAttempts(); saveCards(); savePos();
      toast("Backup importado!"); renderSettings();
    } catch (err) { toast("Não consegui importar: " + esc(err.message)); }
    e.target.value = "";
  });
  $("#resetData").addEventListener("click", () => {
    if (!confirm("Apagar TODO o progresso, cartões e frases suas? (A chave e os áudios continuam.)")) return;
    attempts = []; cards = []; store.set("custom", []); pos = { lesson: "l1", section: 0, index: 0 };
    saveAttempts(); saveCards(); savePos(); toast("Progresso apagado.");
  });

  // ---------------------------------------------------------------- theme (auto / light / dark)
  const THEMES = ["auto", "light", "dark"];
  function applyTheme() {
    const t = settings.theme || "auto";
    if (t === "auto") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
    $("#themeBtn").textContent = t === "light" ? "☀︎" : t === "dark" ? "☾" : "◐";
    $("#themeBtn").title = "Tema: " + (t === "light" ? "claro" : t === "dark" ? "escuro" : "automático (segue o Mac)");
  }
  $("#themeBtn").addEventListener("click", () => {
    settings.theme = THEMES[(THEMES.indexOf(settings.theme || "auto") + 1) % THEMES.length];
    saveSettingsObj(); applyTheme();
    toast("Tema: " + (settings.theme === "light" ? "claro" : settings.theme === "dark" ? "escuro" : "automático (segue o Mac)"));
  });
  applyTheme();

  // ---------------------------------------------------------------- boot
  if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => {};
  syncVerbCards();
  updateDueBadge();
  renderShadowing();
})();
