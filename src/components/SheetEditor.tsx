import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { ChordSheet, Stroke, TextNote } from "../lib/types";
import {
  linesToText, textToSheet, saveSheet, updateSheet, listSheets,
  nextUniqueTitle, replaceSheet, looksLikeChordOnly,
  getSheet, updateSetKey, type SetKey,
} from "../lib/storage";
import type { AskConflict } from "../App";
import { noteToPitchClass, keyPrefersFlats, transposeChord, splitChords } from "../lib/nashville";
import { SheetRenderer } from "./SheetRenderer";
import { exportSongRenderedPdf } from "../lib/pdfExport";
import { DownloadIcon, ArrowLeftIcon, XIcon, PresentIcon, SpotifyIcon } from "./icons";
import { SpotifyDock } from "./SpotifyDock";
import "./SheetEditor.css";

// Chromatic note names by pitch class, in both spellings. Enharmonic keys
// (pitch classes 1, 3, 6, 8, 10) differ between the two.
const SHARP_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const FLAT_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
const ENHARMONIC = new Set([1, 3, 6, 8, 10]);

function keyIndex(note: string): number {
  try {
    return noteToPitchClass(note);
  } catch {
    return 0;
  }
}

// ASCII note (e.g. "Eb") -> display label ("E♭").
function prettyKey(note: string): string {
  return note.replace("#", "♯").replace("b", "♭");
}

// Spell a pitch class as a note string, preferring flats or sharps.
function spellKey(pc: number, flats: boolean): string {
  return (flats ? FLAT_NAMES : SHARP_NAMES)[pc];
}

// F (major or its relatives) is a flat key even though its name has no "b";
// keyPrefersFlats handles that. Explicit sharps/flats still win.
const isFlatSpelling = keyPrefersFlats;

// Token matcher for chord-only lines — mirrors SheetRenderer.transformBarLine
// so a "Transcribe" rewrite produces exactly what the transposed preview shows
// (bar-lines `|`/`:` and lowercase words are left untouched).
const BARLINE_CHORD_RE = /[A-G](?:#|b)?[A-Za-z0-9°+#b()/-]*/g;

// Rewrite the raw editor text so every chord and the {key:} directive are
// expressed in `toKey` instead of `fromKey`. Operates on the raw text (rather
// than the parsed sheet) to preserve the user's exact formatting — chord-only
// spacing, comments, blank lines. Classification matches `textToSheet`, and
// the transpose matches the renderer, so the result equals the current preview
// in ASCII form (the editor keeps `#`/`b`; the preview prettifies to ♯/♭).
function transposeEditorText(text: string, fromKey: string, toKey: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line; // blank
      // {key: X} / {key: Xm}: swap the note, keep the surrounding text + mode.
      const keyDir = line.match(/^(\s*\{key:\s*)([A-G](?:#|b)?)(m?\s*\}.*)$/i);
      if (keyDir) return keyDir[1] + toKey + keyDir[3];
      // Other directives ({title:}, {tempo:}…) and section headers: untouched.
      if (trimmed.startsWith("{") || /^\[section:/i.test(trimmed)) return line;
      // ChordPro lyric line: transpose each bracketed chord in place. A
      // bracket holding several chords ("[D G A]" / "[DG]") transposes each;
      // single chords / non-chord content take the null path, unchanged.
      if (/\[[^\]]+\]/.test(line))
        return line.replace(/\[([^\]]+)\]/g, (_full, c: string) => {
          const parts = splitChords(c);
          const out = parts
            ? parts.map((t) => transposeChord(t, fromKey, toKey)).join(" ")
            : transposeChord(c, fromKey, toKey);
          return `[${out}]`;
        });
      // Chord-only line: transpose each chord token, leaving bar-lines alone.
      // A token may itself be run-together chords ("DG") — split and transpose
      // each, matching the renderer and the bracketed-chord path.
      if (looksLikeChordOnly(line))
        return line.replace(BARLINE_CHORD_RE, (tok) => {
          const parts = splitChords(tok);
          return parts
            ? parts.map((t) => transposeChord(t, fromKey, toKey)).join(" ")
            : transposeChord(tok, fromKey, toKey);
        });
      // Plain lyric / comment line.
      return line;
    })
    .join("\n");
}

interface SetNav {
  id: string;
  name: string;
  /** The key this song plays in within the set. While the song is opened
   *  from a set, the key controls read and write this instead of the
   *  song's own key. */
  songKey: SetKey;
  index: number;
  total: number;
  onPrev?: () => void;
  onNext?: () => void;
}

interface Props {
  initial: ChordSheet;
  onSaved: (sheet: ChordSheet) => void;
  onBack: () => void;
  setNav?: SetNav;
  /** These view modes are owned by the parent so they persist across songs
   *  in a set (this component is remounted per song via a `key` prop). */
  numberMode: boolean;
  onNumberModeChange: (v: boolean) => void;
  editorHidden: boolean;
  onEditorHiddenChange: Dispatch<SetStateAction<boolean>>;
  presenting: boolean;
  onPresentingChange: Dispatch<SetStateAction<boolean>>;
  spotifyOpen: boolean;
  onSpotifyOpenChange: Dispatch<SetStateAction<boolean>>;
  split: number;
  onSplitChange: Dispatch<SetStateAction<number>>;
  annoToolbarCollapsed: boolean;
  onAnnoToolbarCollapsedChange: Dispatch<SetStateAction<boolean>>;
  askConflict: AskConflict;
}

export function SheetEditor({
  initial,
  onSaved,
  onBack,
  setNav,
  numberMode,
  onNumberModeChange,
  editorHidden,
  onEditorHiddenChange,
  presenting,
  onPresentingChange,
  spotifyOpen,
  onSpotifyOpenChange: setSpotifyOpen,
  split,
  onSplitChange,
  annoToolbarCollapsed,
  onAnnoToolbarCollapsedChange,
  askConflict,
}: Props) {
  const [text, setText] = useState(() => linesToText(initial));
  // Text as of the last save, for dirty-tracking and the Save button state.
  const [annotations, setAnnotations] = useState<Stroke[]>(initial.annotations ?? []);
  const [texts, setTexts] = useState<TextNote[]>(initial.texts ?? []);
  // Reference size the strokes/text-boxes above live in. Seeded the first
  // time the user authors something (the AnnotationLayer calls back here),
  // then persisted so future resizes scale annotations proportionally.
  const [annoRef, setAnnoRef] = useState<{ w: number; h: number } | undefined>(
    initial.annoRef,
  );
  const [savedText, setSavedText] = useState(text);
  const [savedAnno, setSavedAnno] = useState(() =>
    JSON.stringify([initial.annotations ?? [], initial.texts ?? []]),
  );
  const [justSaved, setJustSaved] = useState(false);
  const saveTimer = useRef<number | null>(null);
  const annoKey = JSON.stringify([annotations, texts]);
  const dirty = text !== savedText || annoKey !== savedAnno;
  const setNumberMode = onNumberModeChange;
  // Persisted display key (transposed) + accidental spelling. Opened from a
  // set, it's that set's key for this song; otherwise the song's own key
  // (falling back to the key it's written in). Captured once at mount — the
  // editor is remounted per song.
  const [startKey] = useState<SetKey>(() =>
    setNav
      ? setNav.songKey
      : {
          displayKey: initial.displayKey || initial.key,
          preferFlats:
            initial.preferFlats ?? isFlatSpelling(initial.displayKey || initial.key),
        },
  );
  const [setId] = useState(setNav?.id);
  const [displayKey, setDisplayKey] = useState(startKey.displayKey);
  const [preferFlats, setPreferFlats] = useState(startKey.preferFlats);
  const setEditorHidden = onEditorHiddenChange;
  const setPresenting = onPresentingChange;

  // Fullscreen lifecycle for present mode is owned by App.tsx — this
  // component is remounted per song (keyed by sheetId), so managing
  // requestFullscreen/exitFullscreen here would tear down fullscreen on
  // every prev/next navigation.

  // In present mode: Esc exits; ←/→ flip between songs in the set.
  const navRef = useRef(setNav);
  useEffect(() => {
    navRef.current = setNav;
  });
  useEffect(() => {
    if (!presenting) return;
    const isEditable = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        el.isContentEditable
      );
    };
    const scrollPage = (dir: 1 | -1) => {
      const el = presentOverlayRef.current;
      if (!el) return;
      // Scroll roughly a viewport-half per press.
      const step = Math.max(60, el.clientHeight * 0.5);
      el.scrollBy({ top: dir * step, behavior: "smooth" });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Escape inside a textarea (a text annotation, the chord editor) is
      // for cancelling that edit — don't also exit present mode.
      if (isEditable(e.target)) return;
      if (e.key === "Escape") {
        setPresenting(false);
        return;
      }
      const k = e.key.toLowerCase();
      if (e.key === "ArrowRight" || k === "d") {
        e.preventDefault();
        navRef.current?.onNext?.();
      } else if (e.key === "ArrowLeft" || k === "a") {
        e.preventDefault();
        navRef.current?.onPrev?.();
      } else if (e.key === "ArrowDown" || k === "s") {
        e.preventDefault();
        scrollPage(1);
      } else if (e.key === "ArrowUp" || k === "w") {
        e.preventDefault();
        scrollPage(-1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [presenting]);

  // Outside present mode: ←/→ also flip between songs in the set, unless
  // the user is typing (editor textarea, an annotation text box, etc.).
  useEffect(() => {
    if (presenting) return; // already handled by the present-mode listener
    if (!setNav) return;
    const isEditable = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        el.isContentEditable
      );
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (isEditable(e.target)) return;
      e.preventDefault();
      if (e.key === "ArrowRight") navRef.current?.onNext?.();
      else navRef.current?.onPrev?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [presenting, setNav]);

  // Resizable split between the Editor and Preview panes (percent width of
  // the left pane).
  const setSplit = onSplitChange;
  const bodyRef = useRef<HTMLDivElement>(null);
  const renderRef = useRef<HTMLDivElement>(null);
  const presentOverlayRef = useRef<HTMLDivElement>(null);
  const [exporting, setExporting] = useState(false);
  // On phones the editor and preview don't fit side-by-side, so we show one at
  // a time and let this toggle switch between them. Ignored by the desktop
  // layout (both panes show there). Defaults to the formatted sheet.
  const [mobileView, setMobileView] = useState<"editor" | "preview">("preview");
  const dragging = useRef(false);

  const onResizeDown = useCallback((e: React.PointerEvent) => {
    dragging.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);
  const onResizeMove = useCallback((e: React.PointerEvent) => {
    if (!dragging.current || !bodyRef.current) return;
    const rect = bodyRef.current.getBoundingClientRect();
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    setSplit(Math.min(80, Math.max(20, pct)));
  }, []);
  const onResizeUp = useCallback((e: React.PointerEvent) => {
    dragging.current = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
  }, []);
  const resetSplit = useCallback(() => setSplit(50), []);

  // Defer the parse so the preview re-tokenises against a slightly stale
  // copy of the textarea text. Keystrokes stay snappy on long songs because
  // the expensive textToSheet + SheetRenderer chain runs at lower priority
  // (React only commits the deferred result when the input commit settles).
  const deferredText = useDeferredValue(text);
  const sheet = useMemo<ChordSheet>(() => {
    return textToSheet(deferredText, initial);
  }, [deferredText, initial]);

  // When the song's actual key changes (parsed from a `{key:}` directive
  // edit *within this song*), update the display key to it. Local-component
  // setState during render is allowed and converges; we don't touch state
  // belonging to the parent here.
  const [prevSongKey, setPrevSongKey] = useState(sheet.key);
  if (sheet.key !== prevSongKey) {
    setPrevSongKey(sheet.key);
    setDisplayKey(sheet.key);
    setPreferFlats(isFlatSpelling(sheet.key));
  }

  // Persist the per-song display key + accidental whenever they change so
  // navigating back to this song restores its transposition. We write only
  // those two fields (storage.updateSheet), so unsaved text edits aren't
  // disturbed. Skipped on the first render (initial state already matches).
  // Seed the ref with the same values the state was initialised to so the
  // first effect run is a no-op (we only write on actual user changes).
  const persistedKeyRef = useRef(startKey);
  // Linked reference recording. Written straight through to storage on every
  // change (same reasoning as displayKey above: it isn't part of the ChordPro
  // text, so it shouldn't make the editor dirty or wait for a save), and also
  // folded into `toSave` so a later save doesn't rewrite it from `initial`.
  const [spotifyTrackId, setSpotifyTrackId] = useState(initial.spotifyTrackId);
  const onSpotifyLink = useCallback(
    (id: string | undefined) => {
      setSpotifyTrackId(id);
      updateSheet(initial.id, { spotifyTrackId: id });
    },
    [initial.id],
  );

  // Persist the annotation reference size when it's seeded/changed, so a
  // reload renders existing annotations against the same coordinate space.
  const persistedAnnoRef = useRef(initial.annoRef);
  useEffect(() => {
    const a = persistedAnnoRef.current;
    const b = annoRef;
    if ((a?.w ?? 0) === (b?.w ?? 0) && (a?.h ?? 0) === (b?.h ?? 0)) return;
    persistedAnnoRef.current = b;
    if (b) updateSheet(initial.id, { annoRef: b });
  }, [annoRef, initial.id]);
  useEffect(() => {
    const same =
      persistedKeyRef.current.displayKey === displayKey &&
      persistedKeyRef.current.preferFlats === preferFlats;
    if (same) return;
    persistedKeyRef.current = { displayKey, preferFlats };
    if (setId) updateSetKey(setId, initial.id, { displayKey, preferFlats });
    else updateSheet(initial.id, { displayKey, preferFlats });
  }, [displayKey, preferFlats, initial.id, setId]);

  // What a Save writes as the song's own key. In a set, the key controls
  // belong to the set, so keep whatever the song's own key is in storage.
  const ownKey = (): SetKey => {
    if (!setId) return { displayKey, preferFlats };
    const stored = getSheet(initial.id) ?? initial;
    return {
      displayKey: stored.displayKey || stored.key,
      preferFlats:
        stored.preferFlats ?? isFlatSpelling(stored.displayKey || stored.key),
    };
  };

  const onSave = async () => {
    // Re-parse the latest text directly: `sheet` is built from the deferred
    // text and may lag behind the textarea by a few keystrokes.
    const latest = textToSheet(text, initial);
    let toSave: ChordSheet = {
      ...latest,
      annotations,
      texts,
      annoRef,
      ...ownKey(),
      spotifyTrackId,
      updatedAt: Date.now(),
    };

    // Duplicate-title check (case-insensitive, against every other sheet).
    const others = listSheets().filter((s) => s.id !== toSave.id);
    const titleKey = toSave.title.toLowerCase();
    const match = others.find((s) => s.title.toLowerCase() === titleKey);
    if (match) {
      const ans = await askConflict({
        existing: match,
        incoming: toSave,
        remaining: 0,
      });
      if (!ans) return; // user cancelled the save
      if (ans.choice === "replace") {
        // Merge current edits into the existing sheet's slot. Keeps its id
        // and createdAt so set references still resolve, then drops this
        // sheet's id. The editor remounts on the new id via App's `key`.
        const merged: ChordSheet = {
          ...toSave,
          id: match.id,
          createdAt: match.createdAt ?? Date.now(),
        };
        replaceSheet(toSave.id, merged);
        setSavedText(text);
        setSavedAnno(annoKey);
        setJustSaved(true);
        if (saveTimer.current) clearTimeout(saveTimer.current);
        saveTimer.current = window.setTimeout(() => setJustSaved(false), 1800);
        onSaved(merged);
        return;
      }
      // rename: auto-suffix this sheet's title and rewrite the editor text
      // so the {title:} directive matches what's on disk. Swap just the
      // directive line if one exists (preserves the user's other formatting);
      // otherwise rebuild the text from the parsed sheet.
      const taken = new Set(others.map((s) => s.title.toLowerCase()));
      const fresh = nextUniqueTitle(toSave.title, taken);
      toSave = { ...toSave, title: fresh };
      const titleRe = /^\{title:\s*[^}]*\}\s*$/m;
      const freshText = titleRe.test(text)
        ? text.replace(titleRe, `{title: ${fresh}}`)
        : linesToText(toSave);
      setText(freshText);
      setSavedText(freshText);
      saveSheet(toSave);
      setSavedAnno(annoKey);
      setJustSaved(true);
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => setJustSaved(false), 1800);
      onSaved(toSave);
      return;
    }

    saveSheet(toSave);
    setSavedText(text);
    setSavedAnno(annoKey);
    setJustSaved(true);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => setJustSaved(false), 1800);
    onSaved(toSave);
  };
  const onExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      // Render the song off-screen for the PDF (same path used by the song
      // list and set downloads), so the output is consistent regardless of
      // the editor's current view width / column count / panel layout.
      // The current display key, accidental spelling, and annotations are
      // included so the export reflects what you've edited this session.
      await exportSongRenderedPdf({
        ...sheet,
        annotations,
        texts,
        annoRef,
        displayKey,
        preferFlats,
      });
    } catch (e) {
      console.error("PDF export failed", e);
      alert("Sorry — couldn't generate the PDF.");
    } finally {
      setExporting(false);
    }
  };

  // Clear the "Saved" flash timer on unmount.
  useEffect(
    () => () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    },
    [],
  );

  // ⌘/Ctrl+S saves. Ref keeps the listener stable while always calling the
  // latest onSave (which closes over current text/sheet).
  const onSaveRef = useRef(onSave);
  useEffect(() => {
    onSaveRef.current = onSave;
  });
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        onSaveRef.current();
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  // Modifier-free single-key shortcuts. Suppressed while the user is typing
  // in any editable target (chord-editor textarea, text annotation boxes,
  // key dropdown, rename inputs, etc.).
  useEffect(() => {
    const isEditable = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        el.isContentEditable
      );
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditable(e.target)) return;
      const k = e.key.toLowerCase();
      if (k === "f") {
        e.preventDefault();
        setPresenting((p) => !p);
      } else if (k === "e") {
        e.preventDefault();
        setEditorHidden((h) => !h);
      } else if (k === "c") {
        e.preventDefault();
        setNumberMode(false);
      } else if (k === "n") {
        e.preventDefault();
        setNumberMode(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setPresenting, setEditorHidden, setNumberMode]);

  // Step the display key by a semitone (pitch class wraps the octave),
  // spelling it with the preferred accidental.
  const stepKey = useCallback(
    (delta: number) => {
      setDisplayKey((cur) => spellKey((keyIndex(cur) + delta + 12) % 12, preferFlats));
    },
    [preferFlats],
  );

  // ↑ / ↓ transpose the display key while editing. In present mode these
  // keys scroll the overlay instead (handled by the present-mode effect).
  useEffect(() => {
    if (presenting) return;
    if (numberMode) return;
    const isEditable = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        el.isContentEditable
      );
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      if (isEditable(e.target)) return;
      e.preventDefault();
      stepKey(e.key === "ArrowUp" ? 1 : -1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [presenting, numberMode, stepKey]);
  // Pick the ♯ or ♭ spelling for the current key.
  const setAccidental = useCallback(
    (flats: boolean) => {
      setPreferFlats(flats);
      setDisplayKey((cur) => spellKey(keyIndex(cur), flats));
    },
    [],
  );
  const pc = keyIndex(displayKey);
  const isEnharmonic = ENHARMONIC.has(pc);
  // Compare by pitch class so an enharmonic spelling of the song key isn't
  // treated as transposed.
  const transposed = pc !== keyIndex(sheet.key);

  // Bake the current transposition into the editor text: rewrite every chord
  // and the {key:} directive from the song's key into the display key, so the
  // source now *is* the displayed key (songKey == displayKey, no more on-the-
  // fly mapping). After this, chords you type match the preview verbatim.
  // displayKey/preferFlats resync to the new song key via the {key:}-directive
  // effect above; this just marks the song dirty for the user to Save.
  const onTranscribe = useCallback(() => {
    // Parse the latest text (not the deferred `sheet`) for the current key.
    const fromKey = textToSheet(text, initial).key;
    const next = transposeEditorText(text, fromKey, displayKey);
    if (next !== text) setText(next);
  }, [text, initial, displayKey]);

  return (
    <div className="editor-root">
      <div className="editor-toolbar">
        <div className="tb-left">
        <div className="tb-group">
          <button
            className="tb-icon-btn"
            onClick={onBack}
            title="Back to library"
            aria-label="Back to library"
          >
            <ArrowLeftIcon />
          </button>
        </div>
        <div className="tb-title">{sheet.title}</div>
        {setNav && (
          <div className="tb-setnav" title={`Set: ${setNav.name}`}>
            <button
              className="tb-nav"
              onClick={setNav.onPrev}
              disabled={!setNav.onPrev}
              aria-label="Previous song in set"
            >
              ‹
            </button>
            <span className="tb-setpos">
              {setNav.index + 1}/{setNav.total}
            </span>
            <button
              className="tb-nav"
              onClick={setNav.onNext}
              disabled={!setNav.onNext}
              aria-label="Next song in set"
            >
              ›
            </button>
          </div>
        )}
        </div>
        <div className="tb-right">
        <div className="tb-divider" />
        <div className="tb-group">
          <button
            className={`tb-icon-btn${spotifyOpen ? " is-on" : ""}`}
            onClick={() => setSpotifyOpen((v) => !v)}
            aria-label="Reference recording"
            aria-pressed={spotifyOpen}
            title={
              spotifyTrackId
                ? "Reference recording — play along"
                : "Link a reference recording from Spotify"
            }
          >
            <SpotifyIcon />
          </button>
          <button
            className="tb-icon-btn"
            onClick={onExport}
            disabled={exporting}
            aria-label="Download PDF"
            title="Download as PDF — matches this view (chords/numbers, current key, annotations)"
          >
            {exporting ? "…" : <><DownloadIcon /><span className="btn-pdf-label">PDF</span></>}
          </button>
          <button
            onClick={onSave}
            className={`primary save-btn${justSaved ? " is-saved" : ""}`}
            disabled={!dirty && !justSaved}
            title={dirty ? "Save changes (⌘/Ctrl+S)" : "No unsaved changes"}
          >
            {justSaved ? "✓ Saved" : dirty ? "● Save" : "Saved"}
          </button>
          <button
            className="tb-icon-btn"
            onClick={() => setPresenting(true)}
            aria-label="Present"
            title="Present full screen (F · Esc to exit)"
          >
            <PresentIcon />
          </button>
        </div>
        </div>
        <div className="tb-center">
        <div className="tb-group">
          <span
            className="tb-label"
            title={
              setId
                ? `The key for this song in “${setNav?.name}”. Changing it here doesn't change the song's key in All songs or in other sets.`
                : "The key this song opens in from All songs. Sets keep their own key per song."
            }
          >
            {setId ? "Set key" : "Key"}
          </span>
          <div className={`key-stepper${numberMode ? " is-off" : ""}`}>
            <button
              type="button"
              className="key-step"
              onClick={() => stepKey(-1)}
              disabled={numberMode}
              aria-label="Transpose down a semitone"
              title="Down a semitone (↓)"
            >
              −
            </button>
            <select
              className="key-value"
              value={spellKey(pc, preferFlats)}
              onChange={(e) => setDisplayKey(e.target.value)}
              disabled={numberMode}
              aria-label="Display key"
            >
              {Array.from({ length: 12 }, (_, i) => {
                const name = spellKey(i, preferFlats);
                return <option key={i} value={name}>{prettyKey(name)}</option>;
              })}
            </select>
            <button
              type="button"
              className="key-step"
              onClick={() => stepKey(1)}
              disabled={numberMode}
              aria-label="Transpose up a semitone"
              title="Up a semitone (↑)"
            >
              +
            </button>
          </div>
          <div
            className={`acc-toggle${numberMode || !isEnharmonic ? " is-off" : ""}`}
            role="group"
            aria-label="Accidental spelling"
          >
            <button
              type="button"
              className={!preferFlats ? "active" : ""}
              aria-pressed={!preferFlats}
              onClick={() => setAccidental(false)}
              disabled={numberMode || !isEnharmonic}
              title="Use sharps"
            >
              ♯
            </button>
            <button
              type="button"
              className={preferFlats ? "active" : ""}
              aria-pressed={preferFlats}
              onClick={() => setAccidental(true)}
              disabled={numberMode || !isEnharmonic}
              title="Use flats"
            >
              ♭
            </button>
          </div>
          <button
            type="button"
            className="key-reset"
            onClick={() => {
              setDisplayKey(sheet.key);
              setPreferFlats(isFlatSpelling(sheet.key));
            }}
            disabled={numberMode || !transposed}
            title={`Reset to original key (${prettyKey(sheet.key)})`}
          >
            ↺ {prettyKey(sheet.key)}
          </button>
          <button
            type="button"
            className="key-apply"
            onClick={onTranscribe}
            disabled={numberMode || !transposed}
            title={`Rewrite the editor's chords into ${prettyKey(displayKey)} — bakes this transposition into the source so new chords match the preview as typed`}
          >
            ✓ Transcribe to {prettyKey(displayKey)}
          </button>
        </div>
        <div
          className="seg-toggle"
          role="group"
          aria-label="Notation display"
        >
          <button
            type="button"
            className={!numberMode ? "active" : ""}
            aria-pressed={!numberMode}
            onClick={() => setNumberMode(false)}
            title="Chords (C)"
          >
            Chords
          </button>
          <button
            type="button"
            className={numberMode ? "active" : ""}
            aria-pressed={numberMode}
            onClick={() => setNumberMode(true)}
            title="Numbers (N)"
          >
            Numbers
          </button>
        </div>
        </div>
        {/* Phone-only: switch between editing and the formatted sheet instead
            of cramming both on screen. Hidden on desktop via CSS. */}
        <div
          className="seg-toggle tb-viewtoggle"
          role="group"
          aria-label="Show editor or preview"
        >
          <button
            type="button"
            className={mobileView === "editor" ? "active" : ""}
            aria-pressed={mobileView === "editor"}
            onClick={() => {
              setMobileView("editor");
              setEditorHidden(false);
            }}
          >
            Editor
          </button>
          <button
            type="button"
            className={mobileView === "preview" ? "active" : ""}
            aria-pressed={mobileView === "preview"}
            onClick={() => setMobileView("preview")}
          >
            Preview
          </button>
        </div>
      </div>
      <div className="editor-body" ref={bodyRef} data-mview={mobileView}>
        {!editorHidden && (
        <>
        <div className="editor-pane is-editor" style={{ width: `${split}%` }}>
          <h3>Editor</h3>
          <p className="hint">
            ChordPro format. Put chords inline in brackets like <code>[D]Are you [G]hurting</code>.
            Use <code>[section: VERSE 1]</code> for section headings, plain bar-lines like
            <code> | D | G | D | G |</code> for chord-only lines, and <code>{"{key: D}"}</code> /
            <code>{"{title: ...}"}</code> directives at the top.
          </p>
          <textarea
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <div
          className="editor-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize editor and preview"
          onPointerDown={onResizeDown}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeUp}
          onDoubleClick={resetSplit}
          title="Drag to resize · double-click to reset"
        >
          <button
            type="button"
            className="editor-resizer-collapse"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setEditorHidden(true);
            }}
            aria-label="Hide the editor"
            title="Hide the editor (E)"
          >
            ‹
          </button>
        </div>
        </>
        )}
        {editorHidden && (
          <button
            type="button"
            className="editor-peek"
            onClick={() => setEditorHidden(false)}
            aria-label="Show the editor"
            title="Show the editor (E)"
          >
            ›
          </button>
        )}
        <div className="editor-pane">
          <h3>Preview</h3>
          <SheetRenderer
            sheet={sheet}
            numberMode={numberMode}
            displayKey={displayKey}
            annotations={annotations}
            onAnnotationsChange={setAnnotations}
            texts={texts}
            onTextsChange={setTexts}
            annoRef={annoRef ?? null}
            onAnnoRefChange={setAnnoRef}
            annoToolbarCollapsed={annoToolbarCollapsed}
            onAnnoToolbarCollapsedChange={onAnnoToolbarCollapsedChange}
            rootRef={renderRef}
          />
          {/* Inside the preview pane, not the window: the dock belongs to the
              sheet it plays along with, and keeping it here leaves the editor
              textarea full height. */}
          {spotifyOpen && (
            <SpotifyDock
              sheet={sheet}
              trackId={spotifyTrackId}
              onLink={onSpotifyLink}
              onClose={() => setSpotifyOpen(false)}
            />
          )}
        </div>
      </div>
      {presenting && (
        <div className="present-overlay" ref={presentOverlayRef}>
          <button
            className="present-exit"
            onClick={() => setPresenting(false)}
            title="Exit full screen (F · Esc)"
            aria-label="Exit full screen"
          >
            <XIcon />
          </button>
          {setNav && (
            <div className="present-setnav">
              <button
                onClick={setNav.onPrev}
                disabled={!setNav.onPrev}
                aria-label="Previous song in set"
              >
                ‹ Prev
              </button>
              <span>
                {setNav.name} · {setNav.index + 1}/{setNav.total}
              </span>
              <button
                onClick={setNav.onNext}
                disabled={!setNav.onNext}
                aria-label="Next song in set"
              >
                Next ›
              </button>
            </div>
          )}
          <div className="present-sheet">
            <SheetRenderer
              sheet={sheet}
              numberMode={numberMode}
              displayKey={displayKey}
              annotations={annotations}
              onAnnotationsChange={setAnnotations}
              texts={texts}
              onTextsChange={setTexts}
              annoRef={annoRef ?? null}
              onAnnoRefChange={setAnnoRef}
              annoToolbarCollapsed={annoToolbarCollapsed}
              onAnnoToolbarCollapsedChange={onAnnoToolbarCollapsedChange}
            />
          </div>
        </div>
      )}
    </div>
  );
}
