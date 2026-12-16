import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

// The capture form's own keyboard. The form's fields are not <input>s, so no
// operating-system keyboard, autofill or suggestion bar can ever appear (on a
// shared screen those could offer an earlier visitor's address).
//
// Two modes: `email` (lower-case letters, digits, a few symbols, one-tap
// domains) and `name` (letters with capitals; in Chinese, pinyin with a row
// of characters to pick from — the email is always typed in Latin letters).
//
// Keys act on pointerdown. A physical keyboard goes through the same `press`
// (the parent forwards window key events through the ref).

const LETTER_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const DIGITS = '1234567890';
const EMAIL_CHARS = /^[a-z0-9@._%+-]$/;
const DOMAINS = {
  en: ['gmail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com'],
  zh: ['qq.com', '163.com', 'gmail.com', '126.com', 'outlook.com'],
};
const MAX_LEN = { email: 254, name: 40 };
const MAX_BUFFER = 24;
// Characters offered per page: fewer on a phone, where each needs room for a finger.
const pageSize = () => (Math.min(window.innerWidth, window.innerHeight) < 600 && window.innerWidth < 600 ? 5 : 8);

// The longest pinyin syllable the typed letters start with.
function leadingSyllable(table, buffer) {
  for (let n = Math.min(6, buffer.length); n > 0; n--) {
    const head = buffer.slice(0, n);
    if (table[head]) return head;
  }
  return '';
}

const ScreenKeyboard = forwardRef(function ScreenKeyboard(
  { mode, lang, value, onChange, onNext, onComposing, pinyinTable, nextLabel, nextDisabled },
  ref,
) {
  const [shift, setShift] = useState(false);
  const [ime, setIme] = useState(true);
  const [buffer, setBufferState] = useState('');
  const [page, setPage] = useState(0);
  const [PAGE] = useState(pageSize);

  const pinyinOn = mode === 'name' && lang === 'zh' && ime && Boolean(pinyinTable);
  const syllable = pinyinOn && buffer ? leadingSyllable(pinyinTable, buffer) : '';
  const candidates = syllable ? Array.from(pinyinTable[syllable]) : [];
  const pages = Math.max(1, Math.ceil(candidates.length / PAGE));
  const shown = candidates.slice(page * PAGE, page * PAGE + PAGE);
  // A name starts with a capital, and so does each further word.
  const autoCapital = mode === 'name' && !pinyinOn && (value === '' || value.endsWith(' '));
  const capitals = mode === 'name' && !pinyinOn && (shift || autoCapital);

  const setBuffer = (next) => {
    setBufferState(next);
    setPage(0);
    onComposing?.(next);
  };

  // Leaving the field or the input method drops a half-typed syllable.
  useEffect(() => {
    setBufferState('');
    setPage(0);
    setShift(false);
    onComposing?.('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, lang, ime]);

  const append = (text) => {
    const next = value + text;
    if (Array.from(next).length <= MAX_LEN[mode]) onChange(next);
  };

  const choose = (index) => {
    const picked = candidates[index];
    if (!picked) return;
    append(picked);
    setBuffer(buffer.slice(syllable.length));
  };

  const press = (key) => {
    if (key === 'Backspace') {
      if (buffer) setBuffer(buffer.slice(0, -1));
      else onChange(Array.from(value).slice(0, -1).join(''));
      return;
    }
    if (key === 'Enter') {
      // Letters that match no character are kept as typed.
      if (buffer) { append(buffer); setBuffer(''); } else onNext?.();
      return;
    }
    if (key === 'Shift') { setShift((v) => !v); return; }
    if (key === 'Ime') { setIme((v) => !v); return; }
    if (Array.from(key).length !== 1) return;

    if (pinyinOn) {
      if (/^[a-z]$/i.test(key)) {
        if (buffer.length < MAX_BUFFER) setBuffer(buffer + key.toLowerCase());
        return;
      }
      if (buffer) {
        if (key === ' ') {
          if (candidates.length) choose(page * PAGE);
          else { append(buffer); setBuffer(''); }
        } else if (/^[1-9]$/.test(key)) {
          choose(page * PAGE + Number(key) - 1);
        }
        return;
      }
    }

    if (mode === 'email') {
      const ch = key.toLowerCase();
      if (!EMAIL_CHARS.test(ch)) return;
      if (ch === '@' && (value.includes('@') || value === '')) return;
      append(ch);
      return;
    }

    // Name, Latin letters.
    if (key === ' ') {
      if (value !== '' && !value.endsWith(' ')) append(' ');
      return;
    }
    if (/^[a-z]$/.test(key)) {
      append(capitals ? key.toUpperCase() : key);
      setShift(false);
      return;
    }
    if (/^[\p{L}\p{N}.'-]$/u.test(key)) append(key);
  };

  // Timers and the parent call whatever `press` is current.
  const pressRef = useRef(press);
  pressRef.current = press;
  useImperativeHandle(ref, () => ({ press: (key) => pressRef.current(key) }), []);

  // Held backspace repeats.
  const repeatRef = useRef({ delay: null, every: null });
  const stopRepeat = () => {
    clearTimeout(repeatRef.current.delay);
    clearInterval(repeatRef.current.every);
  };
  useEffect(() => stopRepeat, []);
  const startBackspace = (e) => {
    e.preventDefault();
    stopRepeat();
    pressRef.current('Backspace');
    repeatRef.current.delay = setTimeout(() => {
      repeatRef.current.every = setInterval(() => pressRef.current('Backspace'), 70);
    }, 420);
  };

  const down = (key) => (e) => {
    e.preventDefault();
    pressRef.current(key);
  };

  const pickDomain = (domain) => (e) => {
    e.preventDefault();
    const local = value.split('@')[0];
    if (local) onChange(`${local}@${domain}`);
  };

  // Plain functions, not components: a component declared in here would be a
  // new type on every render and React would remount every key mid-press.
  const renderKey = (k, { label, className = '', wide = false } = {}) => (
    <button
      type="button"
      tabIndex={-1}
      key={k}
      className={`sk-key${wide ? ' sk-wide' : ''}${className ? ` ${className}` : ''}`}
      onPointerDown={down(k)}
    >
      {label ?? k}
    </button>
  );

  const letter = (ch) => renderKey(ch, { label: capitals ? ch.toUpperCase() : ch });

  return (
    <div className={`screen-keyboard sk-${mode}`} onContextMenu={(e) => e.preventDefault()}>
      {mode === 'email' && (
        <div className="sk-strip sk-domains">
          {(DOMAINS[lang] || DOMAINS.en).map((domain) => (
            <button
              type="button"
              tabIndex={-1}
              key={domain}
              className="sk-chip"
              onPointerDown={pickDomain(domain)}
            >
              @{domain}
            </button>
          ))}
        </div>
      )}

      {mode === 'name' && lang === 'zh' && (
        <div className="sk-strip sk-candidates" aria-live="polite">
          {pinyinOn && buffer ? (
            <>
              <span className="sk-buffer">{buffer}</span>
              {shown.map((ch, i) => (
                <button
                  type="button"
                  tabIndex={-1}
                  key={`${page}-${i}`}
                  className="sk-candidate"
                  onPointerDown={(e) => { e.preventDefault(); choose(page * PAGE + i); }}
                >
                  <small>{i + 1}</small>{ch}
                </button>
              ))}
              {pages > 1 && (
                <span className="sk-pager">
                  <button type="button" tabIndex={-1} className="sk-page" disabled={page === 0}
                    onPointerDown={(e) => { e.preventDefault(); setPage((p) => Math.max(0, p - 1)); }}>‹</button>
                  <button type="button" tabIndex={-1} className="sk-page" disabled={page >= pages - 1}
                    onPointerDown={(e) => { e.preventDefault(); setPage((p) => Math.min(pages - 1, p + 1)); }}>›</button>
                </span>
              )}
            </>
          ) : (
            <span className="sk-hint">{pinyinOn ? '拼音输入：输入拼音，然后点选汉字' : 'ABC'}</span>
          )}
        </div>
      )}

      <div className="sk-row">{Array.from(DIGITS).map((ch) => renderKey(ch))}</div>
      <div className="sk-row">{Array.from(LETTER_ROWS[0]).map(letter)}</div>
      <div className="sk-row sk-inset">{Array.from(LETTER_ROWS[1]).map(letter)}</div>
      <div className="sk-row">
        {mode === 'name'
          ? renderKey('Shift', { label: '⇧', wide: true, className: shift ? 'sk-on' : '' })
          : renderKey('_', { wide: true })}
        {Array.from(LETTER_ROWS[2]).map(letter)}
        <button
          type="button"
          tabIndex={-1}
          className="sk-key sk-wide"
          aria-label="Backspace"
          onPointerDown={startBackspace}
          onPointerUp={stopRepeat}
          onPointerLeave={stopRepeat}
          onPointerCancel={stopRepeat}
        >
          ⌫
        </button>
      </div>
      <div className="sk-row">
        {mode === 'email' ? (
          <>
            {renderKey('@', { wide: true, className: 'sk-accent' })}
            {renderKey('.')}
            {renderKey('-')}
            <button type="button" tabIndex={-1} className="sk-key sk-wide"
              onPointerDown={(e) => { e.preventDefault(); if (value && !value.endsWith('.')) append('.com'); }}>
              .com
            </button>
          </>
        ) : (
          <>
            {lang === 'zh' && renderKey('Ime', { wide: true, className: 'sk-accent', label: pinyinOn ? '中' : '英' })}
            {renderKey(' ', { label: '', className: 'sk-space' })}
            {renderKey('-')}
            {renderKey("'")}
          </>
        )}
        <button
          type="button"
          tabIndex={-1}
          className="sk-key sk-next"
          disabled={nextDisabled}
          onPointerDown={(e) => { e.preventDefault(); if (!nextDisabled) pressRef.current('Enter'); }}
        >
          {nextLabel}
        </button>
      </div>
    </div>
  );
});

export default ScreenKeyboard;
