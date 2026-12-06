import { useState, useEffect, useRef, useCallback } from "react";
import JSZip from "jszip";
import { api, getToken, API_BASE } from "./api.js";
import { openPdf, closePdf } from "./pdfdeck.js";

export const VOICE_OPTIONS = [
  { value: "m1", label: "صوت رجالي 1" },
  { value: "m2", label: "صوت رجالي 2" },
  { value: "f1", label: "صوت نسائي 1" },
  { value: "f2", label: "صوت نسائي 2" },
];
// Decks saved before the voice update used OpenAI voice names.
const LEGACY_VOICES = { onyx: "m1", ash: "m1", echo: "m2", nova: "f1", coral: "f1", shimmer: "f2" };
export function normalizeVoice(v) {
  if (VOICE_OPTIONS.some((o) => o.value === v)) return v;
  return LEGACY_VOICES[v] || "m1";
}

/* ---------------- PPTX parsing (client-side) ---------------- */

const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function parseXml(text) {
  return new DOMParser().parseFromString(text, "application/xml");
}

function byLocalName(root, name) {
  return Array.from(root.getElementsByTagNameNS("*", name));
}

function resolvePath(baseDir, target) {
  if (target.startsWith("/")) return target.slice(1);
  const parts = (baseDir + "/" + target).split("/");
  const out = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

async function readRels(zip, relsPath, baseDir) {
  const file = zip.file(relsPath);
  if (!file) return [];
  const doc = parseXml(await file.async("text"));
  return byLocalName(doc, "Relationship").map((r) => ({
    id: r.getAttribute("Id"),
    type: r.getAttribute("Type") || "",
    target: resolvePath(baseDir, r.getAttribute("Target") || ""),
  }));
}

function paragraphText(p) {
  return byLocalName(p, "t")
    .map((t) => t.textContent)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function placeholderType(shape) {
  const ph = byLocalName(shape, "ph")[0];
  if (!ph) return null;
  return ph.getAttribute("type") || "body";
}

function extractSlide(doc) {
  let title = "";
  const bullets = [];
  const shapes = [...byLocalName(doc, "sp"), ...byLocalName(doc, "graphicFrame")];
  for (const shape of shapes) {
    const type = placeholderType(shape);
    if (type === "sldNum" || type === "dt" || type === "ftr") continue;
    const paras = byLocalName(shape, "p")
      .filter((p) => p.namespaceURI && p.namespaceURI.includes("drawingml"))
      .map(paragraphText)
      .filter(Boolean);
    if (!paras.length) continue;
    if ((type === "title" || type === "ctrTitle") && !title) {
      title = paras.join(" ");
    } else {
      bullets.push(...paras);
    }
  }
  if (!title && bullets.length) title = bullets.shift();
  return { title, bullets };
}

function extractNotes(doc) {
  const out = [];
  for (const shape of byLocalName(doc, "sp")) {
    const type = placeholderType(shape);
    if (type !== "body") continue;
    byLocalName(shape, "p")
      .filter((p) => p.namespaceURI && p.namespaceURI.includes("drawingml"))
      .map(paragraphText)
      .filter(Boolean)
      .forEach((t) => out.push(t));
  }
  return out.join("\n");
}

export function defaultNarration(slide) {
  const parts = [slide.title, ...(slide.bullets || [])].filter(Boolean);
  return parts.map((p) => p.replace(/[.،؛:]+$/, "")).join(". ") + (parts.length ? "." : "");
}

export async function parsePptx(file) {
  if (!/\.pptx$/i.test(file.name)) {
    throw new Error("الرجاء اختيار ملف PowerPoint بصيغة ‎.pptx (يمكن حفظ ملفات ‎.ppt القديمة بصيغة ‎.pptx من PowerPoint).");
  }
  const zip = await JSZip.loadAsync(file);
  const presFile = zip.file("ppt/presentation.xml");
  if (!presFile) throw new Error("الملف لا يبدو ملف PowerPoint صالحاً.");
  const pres = parseXml(await presFile.async("text"));
  const presRels = await readRels(zip, "ppt/_rels/presentation.xml.rels", "ppt");
  const relById = Object.fromEntries(presRels.map((r) => [r.id, r]));
  let slidePaths = byLocalName(pres, "sldId")
    .map((el) => el.getAttributeNS(REL_NS, "id") || el.getAttribute("r:id"))
    .map((rid) => relById[rid]?.target)
    .filter(Boolean);
  if (!slidePaths.length) {
    slidePaths = Object.keys(zip.files)
      .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
      .sort((a, b) => Number(a.match(/\d+/g).pop()) - Number(b.match(/\d+/g).pop()));
  }

  const slides = [];
  for (const path of slidePaths) {
    const f = zip.file(path);
    if (!f) continue;
    const doc = parseXml(await f.async("text"));
    // Skip hidden slides
    const root = doc.documentElement;
    if (root && root.getAttribute("show") === "0") continue;
    const { title, bullets } = extractSlide(doc);
    const dir = path.split("/").slice(0, -1).join("/");
    const name = path.split("/").pop();
    const rels = await readRels(zip, `${dir}/_rels/${name}.rels`, dir);
    const notesRel = rels.find((r) => r.type.endsWith("/notesSlide"));
    let notes = "";
    if (notesRel && zip.file(notesRel.target)) {
      notes = extractNotes(parseXml(await zip.file(notesRel.target).async("text")));
    }
    const slide = { title, bullets };
    slide.narration = (notes || defaultNarration(slide)).slice(0, 4000);
    slides.push(slide);
  }
  if (!slides.length) throw new Error("لم يتم العثور على شرائح تحتوي نصاً في الملف.");
  return slides;
}

/* ---------------- Slide player with AI narration ---------------- */

const isArabic = (t) => /[؀-ۿ]/.test(t || "");

// Split bilingual text (English + Arabic on the same slide) into runs by language so
// each run is read by a matching voice. Single-word runs (e.g. "HbA1c") stay inside
// the surrounding language to avoid choppy audio. Mirrors the server-side logic.
export function segmentByLang(text) {
  const spaced = String(text || "")
    .replace(/([^\s؀-ۿ])([؀-ۿ])/g, "$1 $2")
    .replace(/([؀-ۿ])([A-Za-z(\[])/g, "$1 $2");
  const runs = [];
  for (const w of spaced.split(/(\s+)/).filter((x) => x.length)) {
    const lang = /[؀-ۿ]/.test(w) ? "ar" : /[A-Za-z]/.test(w) ? "en" : null;
    const last = runs[runs.length - 1];
    if (!last) runs.push({ lang, text: w, words: lang ? 1 : 0 });
    else if (lang === null || lang === last.lang || last.lang === null) {
      last.text += w;
      if (lang) {
        last.lang = last.lang || lang;
        last.words += 1;
      }
    } else runs.push({ lang, text: w, words: 1 });
  }
  while (runs.length > 1) {
    let pick = -1;
    let best = null;
    runs.forEach((r, i) => {
      if (r.words >= 2) return;
      const nb = Math.max(runs[i - 1]?.words || 0, runs[i + 1]?.words || 0);
      if (!best || r.words < best[0] || (r.words === best[0] && -nb < best[1])) {
        best = [r.words, -nb];
        pick = i;
      }
    });
    if (pick < 0) break;
    const left = runs[pick - 1];
    const right = runs[pick + 1];
    const j = !right || (left && left.words >= right.words) ? pick - 1 : pick + 1;
    const [x, y] = j < pick ? [runs[j], runs[pick]] : [runs[pick], runs[j]];
    runs.splice(Math.min(pick, j), 2, { lang: runs[j].lang, text: x.text + y.text, words: x.words + y.words });
  }
  const out = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && last.lang === r.lang) last.text += r.text;
    else out.push({ lang: r.lang || "ar", text: r.text });
  }
  return out.map((r) => ({ lang: r.lang, text: r.text.trim() })).filter((r) => r.text);
}

// Browser voices: prefer high-quality "Natural"/"Online"/"Neural" voices (e.g. Microsoft
// Hamed/Zariyah in Edge, Google voices in Chrome), Saudi Arabic first, matching gender.
const MALE_HINTS = /hamed|naayf|shakir|fahed|hamdan|omar|bassel|rami|taim|moaz|shakir|guy|davis|andrew|brian|christopher|eric|roger|steffan|male|david|mark|james|daniel/i;
const FEMALE_HINTS = /zariyah|hoda|salma|amina|layla|mouna|reem|sana|fatima|aria|jenny|emma|ava|michelle|ana|female|zira|samantha|susan|hazel|libby/i;

function pickBrowserVoice(lang, gender) {
  const voices = window.speechSynthesis.getVoices() || [];
  const want = lang === "ar" ? "ar" : "en";
  let best = null;
  let bestScore = -1;
  for (const v of voices) {
    const vl = (v.lang || "").toLowerCase().replace("_", "-");
    if (!vl.startsWith(want)) continue;
    let score = 1;
    if (/natural|online|neural|wavenet|premium|enhanced/i.test(v.name)) score += 5;
    if (/^google/i.test(v.name)) score += 2;
    if (want === "ar" && vl === "ar-sa") score += 2;
    if (want === "en" && vl === "en-us") score += 1;
    if (gender === "male" && MALE_HINTS.test(v.name)) score += 3;
    if (gender === "female" && FEMALE_HINTS.test(v.name)) score += 3;
    if (gender === "male" && FEMALE_HINTS.test(v.name)) score -= 2;
    if (gender === "female" && MALE_HINTS.test(v.name)) score -= 2;
    if (score > bestScore) {
      bestScore = score;
      best = v;
    }
  }
  return best;
}

// Chrome/Edge load voices asynchronously; warm them up early.
if (typeof window !== "undefined" && "speechSynthesis" in window) {
  try {
    window.speechSynthesis.getVoices();
    window.speechSynthesis.onvoiceschanged = () => window.speechSynthesis.getVoices();
  } catch (e) {
    /* ignore */
  }
}

function speakWithBrowser(text, onEnd, voiceId) {
  if (!("speechSynthesis" in window)) return false;
  const synth = window.speechSynthesis;
  synth.cancel();
  const gender = String(voiceId || "m1").startsWith("f") ? "female" : "male";
  // Chrome cuts off long utterances (~15s), so also split each language run by sentence.
  const parts = [];
  for (const seg of segmentByLang(text)) {
    let cur = "";
    for (const sen of seg.text.split(/(?<=[.!?؟،؛:\n])\s+/)) {
      if ((cur + " " + sen).length > 180 && cur) {
        parts.push({ lang: seg.lang, text: cur });
        cur = sen;
      } else cur = cur ? cur + " " + sen : sen;
    }
    if (cur.trim()) parts.push({ lang: seg.lang, text: cur });
  }
  if (!parts.length) {
    setTimeout(onEnd, 300);
    return true;
  }
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    onEnd && onEnd();
  };
  parts.forEach((part, i) => {
    const u = new SpeechSynthesisUtterance(part.text);
    u.lang = part.lang === "ar" ? "ar-SA" : "en-US";
    const v = pickBrowserVoice(part.lang, gender);
    if (v) u.voice = v;
    u.rate = 0.95;
    if (i === parts.length - 1) {
      u.onend = done;
      u.onerror = done;
    }
    synth.speak(u);
  });
  return true;
}

// Renders one page of the lecture PDF exactly as designed (fits the container width).
function PdfSlideView({ loader, index, total, fit, onFail }) {
  const holderRef = useRef(null);
  const canvasRef = useRef(null);
  const [doc, setDoc] = useState(null);
  const [error, setError] = useState("");
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);

  useEffect(() => {
    let alive = true;
    let loaded = null;
    setError("");
    loader()
      .then((data) => openPdf(new Uint8Array(data)))
      .then((d) => {
        loaded = d;
        if (alive) setDoc(d);
        else closePdf(d);
      })
      .catch((e) => {
        if (!alive) return;
        setError("تعذّر تحميل ملف المحاضرة (PDF). حدّث الصفحة وحاول مرة أخرى.");
        onFail && onFail(e);
      });
    return () => {
      alive = false;
      if (loaded) closePdf(loaded);
    };
  }, [loader]);

  useEffect(() => {
    const el = holderRef.current;
    if (!el) return undefined;
    const update = () => {
      setWidth(el.clientWidth);
      setHeight(el.clientHeight);
    };
    update();
    if (typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!doc || !width || !canvasRef.current) return undefined;
    let task = null;
    let cancelled = false;
    doc
      .getPage(Math.min(index + 1, doc.numPages))
      .then((page) => {
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        const scale = fit && height ? Math.min(width / base.width, height / base.height) : width / base.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: scale * dpr });
        const canvas = canvasRef.current;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        const ctx = canvas.getContext("2d");
        if ("direction" in ctx) ctx.direction = "ltr";
        task = page.render({ canvasContext: ctx, viewport });
        return task.promise;
      })
      .catch((e) => {
        if (e && e.name === "RenderingCancelledException") return;
        if (!cancelled) setError("تعذّر عرض الشريحة.");
      });
    return () => {
      cancelled = true;
      if (task) task.cancel();
    };
  }, [doc, index, width, height, fit]);

  return (
    <div className="pdf-slide" ref={holderRef}>
      {error ? <div className="error-box">{error}</div> : !doc ? <div className="pdf-slide-loading">⏳ جارِ تحميل الشرائح…</div> : null}
      <canvas ref={canvasRef} dir="ltr" className="pdf-slide-canvas" aria-label={`الشريحة ${index + 1} من ${total}`} />
      <div className="slide-number pdf-slide-number" dir="ltr">
        {index + 1} / {total}
      </div>
    </div>
  );
}

// Whether lecture narration is switched on by the admin (cached for the session; muted if unknown).
let audioStatusPromise = null;
let slideSecondsValue = "auto";
// How long each slide stays on screen: "auto" (narration / reading time) or a fixed number of seconds (admin setting).
export const SLIDE_SECONDS_CHOICES = [5, 7, 10, 15, 30];
export function normalizeSlideSeconds(v) {
  const n = Number(v);
  return SLIDE_SECONDS_CHOICES.includes(n) ? n : "auto";
}
export function lectureAudioStatus(refresh = false) {
  if (!audioStatusPromise || refresh) {
    audioStatusPromise = api
      .ttsStatus()
      .then((d) => {
        slideSecondsValue = normalizeSlideSeconds(d.slide_seconds);
        return d.lecture_audio === true;
      })
      .catch(() => false);
  }
  return audioStatusPromise;
}
export function lectureSlideSeconds(refresh = false) {
  return lectureAudioStatus(refresh).then(() => slideSecondsValue);
}

// Silent mode: each slide stays on screen for a reading time based on its text.
function readingMs(text) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
  return Math.min(40, Math.max(6, Math.round(words / 2.5))) * 1000;
}

export function SlidePlayer({ deck, lectureId, trackTime, onComplete, pdfLoader }) {
  const slides = deck?.slides || [];
  const voice = normalizeVoice(deck?.voice);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [mode, setMode] = useState("ai"); // ai | browser
  const [audioOn, setAudioOn] = useState(null); // null while checking
  const [slideSeconds, setSlideSeconds] = useState("auto");
  const [showIntro, setShowIntro] = useState(!!trackTime); // instructions before a trainee starts
  const audioEndRef = useRef(null);
  const showIntroRef = useRef(showIntro);
  useEffect(() => {
    showIntroRef.current = showIntro;
  }, [showIntro]);
  // The instructions stay on screen until the trainee presses «فهمت» (also if trackTime arrives late).
  useEffect(() => {
    if (trackTime) setShowIntro(true);
  }, [trackTime]);
  useEffect(() => {
    let alive = true;
    lectureSlideSeconds().then((s) => alive && setSlideSeconds(s));
    lectureAudioStatus().then((on) => alive && setAudioOn(on));
    return () => {
      alive = false;
    };
  }, []);
  const [error, setError] = useState("");
  const [finished, setFinished] = useState(false);
  const audioRef = useRef(null);
  const cacheRef = useRef({});
  const playingRef = useRef(false);
  const indexRef = useRef(0);
  const pendingSecondsRef = useRef(0);
  const tokenRef = useRef(0); // invalidates stale "ended" callbacks
  const [heard, setHeard] = useState(() => new Set());
  const [pdfFailed, setPdfFailed] = useState(false); // PDF could not be shown on this device → text slides
  const playerRef = useRef(null);
  const [fullscreen, setFullscreen] = useState(false); // native or CSS (iPhone has no Fullscreen API for pages)
  const heardRef = useRef(heard);
  useEffect(() => {
    heardRef.current = heard;
  }, [heard]);

  useEffect(() => {
    indexRef.current = index;
  }, [index]);

  // Watch-time tracking while narration plays (trainees only)
  useEffect(() => {
    if (!trackTime || !lectureId) return undefined;
    const tick = setInterval(() => {
      if (playingRef.current && document.visibilityState === "visible") pendingSecondsRef.current += 5;
      if (pendingSecondsRef.current >= 20) {
        const s = pendingSecondsRef.current;
        pendingSecondsRef.current = 0;
        api.heartbeatLecture(lectureId, s).catch(() => {});
      }
    }, 5000);
    return () => {
      clearInterval(tick);
      const s = pendingSecondsRef.current;
      pendingSecondsRef.current = 0;
      if (s > 0) api.heartbeatLecture(lectureId, s).catch(() => {});
    };
  }, [trackTime, lectureId]);

  // Stop everything on unmount
  useEffect(
    () => () => {
      playingRef.current = false;
      if (audioRef.current) audioRef.current.pause();
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
      Object.values(cacheRef.current).forEach((u) => URL.revokeObjectURL(u));
    },
    [],
  );

  const getAudioUrl = useCallback(
    async (i) => {
      const text = slides[i]?.narration || defaultNarration(slides[i] || {});
      const key = `${voice}|${text}`;
      if (cacheRef.current[key]) return cacheRef.current[key];
      const blob = await api.tts(text, voice, { lectureId, slideIndex: i });
      const url = URL.createObjectURL(blob);
      cacheRef.current[key] = url;
      return url;
    },
    [slides, voice, lectureId],
  );

  const handleSlideEnded = useCallback(() => {
    if (!playingRef.current) return;
    tokenRef.current += 1;
    const i = indexRef.current;
    // The narration of slide i played to the end → count it as listened.
    setHeard((prev) => {
      if (prev.has(i)) return prev;
      const next = new Set(prev);
      next.add(i);
      return next;
    });
    if (trackTime && lectureId) {
      // Saved on the server; one retry if the network drops for a moment.
      api.slideProgress(lectureId, i).catch(() => setTimeout(() => api.slideProgress(lectureId, i).catch(() => {}), 2500));
    }
    // The lecture counts as completed only when every slide was listened to.
    const isNew = !heardRef.current.has(i);
    const all = heardRef.current.size + (isNew ? 1 : 0) >= slides.length;
    const firstMissing = () => {
      for (let k = 0; k < slides.length; k++) if (k !== i && !heardRef.current.has(k)) return k;
      return -1;
    };
    if (all && (isNew || i === slides.length - 1)) {
      playingRef.current = false;
      setPlaying(false);
      setFinished(true);
      onComplete && onComplete();
    } else if (trackTime) {
      // Continue with the next slide not yet listened to (after this one, then from the start).
      let m = -1;
      for (let k = i + 1; k < slides.length; k++) if (!heardRef.current.has(k)) { m = k; break; }
      if (m < 0) m = firstMissing();
      if (m >= 0) {
        setIndex(m);
      } else {
        playingRef.current = false;
        setPlaying(false);
        setFinished(true);
      }
    } else if (i < slides.length - 1) {
      setIndex(i + 1);
      // playback continues via effect below
    } else {
      playingRef.current = false;
      setPlaying(false);
      setFinished(true);
    }
  }, [slides.length, onComplete, trackTime, lectureId]);

  // Resume: slides already listened to (saved on the server, any device / earlier visit) count too.
  const resumedRef = useRef(false);
  useEffect(() => {
    if (!trackTime || !lectureId || !slides.length) return undefined;
    let alive = true;
    fetch(`${API_BASE}/api/lectures/slide-progress?lecture_id=${encodeURIComponent(lectureId)}`, {
      headers: { Authorization: `Bearer ${getToken()}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!alive || !d || !Array.isArray(d.heard)) return;
        const saved = d.heard.filter((n) => Number.isInteger(n) && n >= 0 && n < slides.length);
        if (!saved.length) return;
        setHeard((prev) => {
          const next = new Set(prev);
          saved.forEach((n) => next.add(n));
          heardRef.current = next;
          return next;
        });
        const merged = new Set([...heardRef.current, ...saved]);
        if (merged.size >= slides.length) {
          onComplete && onComplete();
        } else if (!resumedRef.current && !playingRef.current && indexRef.current === 0) {
          // start where the learner stopped: the first slide not yet listened to
          for (let k = 0; k < slides.length; k++) {
            if (!merged.has(k)) {
              setIndex(k);
              break;
            }
          }
        }
        resumedRef.current = true;
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackTime, lectureId, slides.length]);

  const playSlide = useCallback(
    async (i) => {
      setError("");
      const text = slides[i]?.narration || defaultNarration(slides[i] || {});
      const token = ++tokenRef.current;
      const fixedMs = slideSeconds === "auto" ? 0 : slideSeconds * 1000;
      const startedAt = Date.now();
      // With a fixed speed the slide stays at least that long (narration is never cut off).
      const onEnd = () => {
        if (token !== tokenRef.current) return;
        const wait = fixedMs - (Date.now() - startedAt);
        if (wait > 50) setTimeout(() => token === tokenRef.current && handleSlideEnded(), wait);
        else handleSlideEnded();
      };
      audioEndRef.current = onEnd;
      if (!audioOn) {
        setTimeout(onEnd, fixedMs || readingMs(text));
        return;
      }
      if (!text.trim()) {
        setTimeout(onEnd, fixedMs || 1500);
        return;
      }
      if (mode === "browser") {
        const ok = speakWithBrowser(text, onEnd, voice);
        if (!ok) {
          setError("المتصفح لا يدعم القراءة الصوتية.");
          playingRef.current = false;
          setPlaying(false);
        }
        return;
      }
      try {
        setLoadingAudio(true);
        const url = await getAudioUrl(i);
        if (!playingRef.current || indexRef.current !== i || token !== tokenRef.current) return;
        const audio = audioRef.current;
        audio.src = url;
        await audio.play();
        // Prefetch next slide's audio
        if (i + 1 < slides.length) getAudioUrl(i + 1).catch(() => {});
      } catch (err) {
        if (err.name === "NotAllowedError") {
          playingRef.current = false;
          setPlaying(false);
          setError("اضغط زر التشغيل لبدء القراءة الصوتية.");
        } else {
          // AI voice not configured or unavailable (e.g. no credit) → browser voice.
          setMode("browser");
          const ok = speakWithBrowser(text, onEnd, voice);
          if (!ok) {
            setError(err.message || "تعذّر تشغيل الصوت.");
            playingRef.current = false;
            setPlaying(false);
          }
        }
      } finally {
        setLoadingAudio(false);
      }
    },
    [slides, mode, voice, getAudioUrl, handleSlideEnded, audioOn, slideSeconds],
  );

  // When index changes while playing, narrate the new slide
  useEffect(() => {
    if (playingRef.current) playSlide(index);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index]);

  function stopAudio() {
    tokenRef.current += 1;
    if (audioRef.current) audioRef.current.pause();
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  }

  function togglePlay() {
    if (playing) {
      playingRef.current = false;
      setPlaying(false);
      stopAudio();
    } else {
      playingRef.current = true;
      setPlaying(true);
      setFinished(false);
      // Learner on a slide already listened to while others are missing → continue from the next missing slide.
      let start = index;
      if (trackTime && heardRef.current.has(index) && heardRef.current.size < slides.length) {
        const order = [...Array(slides.length).keys()];
        const after = order.find((k) => k > index && !heardRef.current.has(k));
        const before = order.find((k) => !heardRef.current.has(k));
        start = after ?? before ?? index;
      }
      if (start !== index) setIndex(start); // the index effect starts the narration
      else playSlide(index);
    }
  }

  const nativeFsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  useEffect(() => {
    const onChange = () => {
      if (!nativeFsElement()) setFullscreen((f) => (f === "native" ? false : f));
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, []);
  // CSS full screen: lock page scroll, Esc closes.
  useEffect(() => {
    if (fullscreen !== "css") return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e) => e.key === "Escape" && setFullscreen(false);
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [fullscreen]);

  async function toggleFullscreen() {
    if (fullscreen === "native") {
      try {
        await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      } catch (e) {
        /* ignore */
      }
      setFullscreen(false);
      return;
    }
    if (fullscreen === "css") {
      setFullscreen(false);
      return;
    }
    const el = playerRef.current;
    const req = el && (el.requestFullscreen || el.webkitRequestFullscreen);
    if (req) {
      try {
        await req.call(el);
        setFullscreen("native");
        try {
          await screen.orientation.lock("landscape");
        } catch (e) {
          /* not supported */
        }
        return;
      } catch (e) {
        /* fall back to CSS */
      }
    }
    setFullscreen("css");
  }

  function goTo(i) {
    if (i < 0 || i >= slides.length) return;
    stopAudio();
    setIndex(i);
  }

  useEffect(() => {
    function onKey(e) {
      if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
      if (showIntroRef.current) return; // instructions are open
      // RTL: left arrow = next, right arrow = previous
      if (e.key === "ArrowLeft") goTo(indexRef.current + 1);
      if (e.key === "ArrowRight") goTo(indexRef.current - 1);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slides.length]);

  if (!slides.length) return null;
  const slide = slides[index];
  const rtl = isArabic(slide.title + slide.bullets.join(" "));
  const progress = ((index + 1) / slides.length) * 100;

  const isPdf = deck?.kind === "pdf" && !!pdfLoader && !pdfFailed;
  const missing = slides.map((_, i) => i).filter((i) => !heard.has(i));

  return (
    <div ref={playerRef} className={`slide-player${fullscreen ? " is-fullscreen" : ""}`}>
      <div className="slide-stage-wrap">
      {isPdf ? (
        <PdfSlideView loader={pdfLoader} index={index} total={slides.length} fit={!!fullscreen} onFail={() => setPdfFailed(true)} />
      ) : (
      <div className="slide-stage">
        <div className={`slide-card ${rtl ? "rtl" : "ltr"}`} dir={rtl ? "rtl" : "ltr"}>
          {slide.title && <h3 className="slide-title">{slide.title}</h3>}
          {slide.bullets.length > 0 && (
            <ul className="slide-bullets">
              {slide.bullets.map((b, i) => (
                <li key={i}>{b}</li>
              ))}
            </ul>
          )}
          <div className="slide-number">
            {index + 1} / {slides.length}
          </div>
        </div>
      </div>
      )}
        <button
          type="button"
          className="slide-fs-btn"
          onClick={toggleFullscreen}
          aria-label={fullscreen ? "الخروج من ملء الشاشة" : "ملء الشاشة"}
          title={fullscreen ? "الخروج من ملء الشاشة" : "ملء الشاشة"}
        >
          {fullscreen ? (
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z" /></svg>
          ) : (
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" /></svg>
          )}
        </button>
      </div>
      <div className="slide-progress">
        <div className="slide-progress-bar" style={{ width: `${progress}%` }} />
      </div>
      <div className="slide-controls">
        <button className="btn btn-small" onClick={() => goTo(index - 1)} disabled={index === 0} aria-label="الشريحة السابقة">
          ▶ السابقة
        </button>
        <button className="btn btn-primary slide-play" onClick={togglePlay}>
          {loadingAudio
            ? "⏳ جارِ تجهيز الصوت…"
            : playing
              ? "⏸ إيقاف مؤقت"
              : !audioOn
                ? index === 0 && !finished
                  ? "▶ تشغيل العرض"
                  : "▶ متابعة"
                : index === 0 && !finished
                  ? "🔊 تشغيل العرض الصوتي"
                  : "🔊 متابعة"}
        </button>
        <button
          className="btn btn-small"
          onClick={() => goTo(index + 1)}
          disabled={index === slides.length - 1}
          aria-label="الشريحة التالية"
        >
          التالية ◀
        </button>
      </div>
      {trackTime && (
        <p className="hint slide-heard">
          {audioOn ? "🎧 استمعت إلى" : "👁 شاهدت"} {heard.size} من {slides.length} شريحة (
          {Math.round((heard.size / slides.length) * 100)}٪)
        </p>
      )}
      {pdfFailed && (
        <p className="hint warn-text">
          ⚠️ تعذّر عرض تصميم الشرائح على هذا الجهاز، فتُعرض نصوص الشرائح بدلاً منه ويمكنك إكمال المحاضرة والاختبار بشكل طبيعي.
          للعرض الكامل حدّث نظام الجهاز (iOS / macOS) إلى أحدث إصدار، أو افتح المنصة من Google Chrome على الكمبيوتر.
        </p>
      )}
      {audioOn === false && (
        <p className="hint">
          🔇 الصوت متوقف حالياً — تنتقل الشرائح تلقائياً{" "}
          {slideSeconds === "auto" ? "بعد مدة القراءة" : `كل ${slideSeconds} ${slideSeconds <= 10 ? "ثوانٍ" : "ثانية"}`}.
        </p>
      )}
      {audioOn && mode === "browser" && (
        <p className="hint">يتم استخدام صوت المتصفح حالياً لأن خدمة الصوت الاحترافي (Google) غير مفعّلة بعد.</p>
      )}
      {error && <div className="error-box">{error}</div>}
      {showIntro && (
        <div
          role="dialog"
          aria-modal="true"
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", zIndex: 10000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
        >
          <div
            dir="rtl"
            style={{ background: "#fff", color: "#1f2937", borderRadius: 14, maxWidth: 480, width: "100%", padding: "20px 22px", boxShadow: "0 12px 40px rgba(0,0,0,0.3)", textAlign: "right", lineHeight: 1.9, maxHeight: "90vh", overflowY: "auto" }}
          >
            <h3 style={{ marginTop: 0, color: "#14532d" }}>📋 تعليمات قبل بدء المحاضرة</h3>
            <ol style={{ paddingInlineStart: 22, margin: "0 0 16px" }}>
              <li>اسمح للمحاضرة بتقليب الشرائح <b>تلقائياً</b>، ولا تتخطَّ الشرائح يدوياً.</li>
              <li>بعد اكتمال جميع الشرائح يُفتح لك <b>الاختبار البعدي</b>.</li>
              <li>بعد الاختبار يظهر <b>تقييم المدرب</b>.</li>
              <li>بعد التقييم تصدر لك <b>شهادة الحضور</b>.</li>
            </ol>
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: "100%" }}
              onClick={() => {
                setShowIntro(false);
                if (!playingRef.current) togglePlay();
              }}
            >
              فهمت، ابدأ المحاضرة ▶
            </button>
          </div>
        </div>
      )}
      {trackTime && heard.size > 0 && missing.length > 0 && !playing && (
        <div className="feedback-locked">
          ⚠️ لم تكتمل المحاضرة بعد: بقيت {missing.length} شريحة لم {audioOn ? "تستمع إليها" : "تُعرض"} كاملة
          {missing.length <= 15 ? ` (رقم ${missing.map((m) => m + 1).join("، ")})` : ""}. يُفتح الاختبار البعدي بعد إكمال جميع
          الشرائح، واضغط «تشغيل» ليُكمل العرض الشرائح المتبقية تلقائياً.{" "}
          <button className="btn btn-small" onClick={() => goTo(missing[0])}>
            الانتقال إلى الشريحة {missing[0] + 1}
          </button>
        </div>
      )}
      {!trackTime && index === slides.length - 1 && !finished && (
        <button
          className="btn btn-success btn-small"
          onClick={() => {
            stopAudio();
            playingRef.current = false;
            setPlaying(false);
            setFinished(true);
            onComplete && onComplete();
          }}
        >
          ✔ أنهيت العرض
        </button>
      )}
      <audio ref={audioRef} onEnded={() => (audioEndRef.current ? audioEndRef.current() : handleSlideEnded())} preload="auto" />
    </div>
  );
}
