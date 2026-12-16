import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import ScreenKeyboard from './ScreenKeyboard.jsx';

// The visitor's side of capture-to-email: an overlay that opens with the
// picture just taken and walks through preview → name and email → confirm →
// done. English or Chinese, chosen on the first screen.
//
// The email goes out while the visitor waits: "done" is shown only when it was
// really sent (onSubmit resolves). If not, the form says so and keeps what was
// typed, so trying again is one tap. Nothing is stored anywhere.
//
// An abandoned form must not block the next visitor: after IDLE_MS without a
// touch it counts down and closes, discarding what was typed.

const IDLE_MS = 60000;
const COUNTDOWN_S = 15;
const DONE_CLOSE_S = 12;
const EMAIL_PATTERN = /^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const COMMON_DOMAINS = [
  'gmail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com', 'live.com',
  'qq.com', '163.com', '126.com', 'foxmail.com', 'sina.com',
];

const STRINGS = {
  en: {
    previewTitle: 'Your picture',
    again: 'Paint again',
    send: 'Send it to my email',
    save: 'Save image',
    name: 'Your name',
    nameHint: 'optional',
    email: 'Your email',
    next: 'Next',
    consent: 'Your name and email are used only to send you this picture.',
    didYouMean: 'Did you mean',
    confirmTitle: 'Is this right?',
    fix: 'Change',
    confirmSend: 'Send',
    sending: 'Sending…',
    doneTitle: 'Sent!',
    doneText: 'Your picture should reach your inbox in a few minutes. If you do not see it, check your spam folder.',
    close: 'Done',
    errorTitle: 'Something went wrong',
    errorText: 'The picture could not be taken. Please try again.',
    failedTitle: 'It was not sent',
    failedText: 'The email could not be sent right now. Nothing was lost: you can try again.',
    retry: 'Try again',
    back: 'Back',
    idle: (n) => `Still there? Closing in ${n}`,
    stay: 'I am still here',
  },
  zh: {
    previewTitle: '你的作品',
    again: '继续创作',
    send: '发送到我的邮箱',
    save: '保存图片',
    name: '你的名字',
    nameHint: '选填',
    email: '你的邮箱',
    next: '下一步',
    consent: '你的名字和邮箱仅用于向你发送这张图片。',
    didYouMean: '你是想输入',
    confirmTitle: '请确认',
    fix: '修改',
    confirmSend: '发送',
    sending: '正在发送…',
    doneTitle: '已发送！',
    doneText: '图片会在几分钟内到达你的邮箱。如果没有看到，请查看垃圾邮件箱。',
    close: '完成',
    errorTitle: '出错了',
    errorText: '未能生成图片，请重试。',
    failedTitle: '未能发送',
    failedText: '邮件暂时无法发送。图片还在，你可以再试一次。',
    retry: '重试',
    back: '返回',
    idle: (n) => `还在吗？${n} 秒后关闭`,
    stay: '我还在',
  },
};

const validEmail = (value) => value.length <= 254 && EMAIL_PATTERN.test(value) && !value.includes('..');

// One slip away (a changed, missing or extra character, or two swapped)?
function oneEditApart(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

// "name@gmial.com" → "name@gmail.com", or null when the domain looks fine.
function suggestEmail(value) {
  const at = value.indexOf('@');
  if (at < 1) return null;
  const domain = value.slice(at + 1);
  if (!domain.includes('.') || COMMON_DOMAINS.includes(domain)) return null;
  const close = COMMON_DOMAINS.find((d) => oneEditApart(domain, d));
  return close ? `${value.slice(0, at)}@${close}` : null;
}

function initialLang() {
  return /^zh\b/i.test(navigator.language || '') ? 'zh' : 'en';
}

// Shows the captured canvas without encoding it, scaled to at most `maxSide`.
function Picture({ canvas, maxSide, className }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
    ref.current.width = Math.round(canvas.width * scale);
    ref.current.height = Math.round(canvas.height * scale);
    const ctx = ref.current.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvas, 0, 0, ref.current.width, ref.current.height);
  }, [canvas, maxSide]);
  return <canvas ref={ref} className={className} aria-hidden="true" />;
}

export default function CaptureFlow({ shot, onClose, onSubmit, onSave }) {
  const [lang, setLang] = useState(initialLang);
  const [step, setStep] = useState(shot.error ? 'error' : 'preview');
  const [field, setField] = useState('name');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [composing, setComposing] = useState('');
  const [pinyinTable, setPinyinTable] = useState(null);
  const [busy, setBusy] = useState(false);
  const [countdown, setCountdown] = useState(null);
  const keyboardRef = useRef(null);
  const lastActivityRef = useRef(Date.now());
  const t = STRINGS[lang];

  // The pinyin table (its own chunk, 18 kB gzipped) is fetched when the form opens, so
  // it is there by the time someone picks Chinese and starts typing.
  useEffect(() => {
    let alive = true;
    import('../data/pinyinTable.js')
      .then((m) => { if (alive) setPinyinTable(m.default); })
      .catch(() => { /* Latin letters still work */ });
    return () => { alive = false; };
  }, []);

  const touch = useCallback(() => {
    lastActivityRef.current = Date.now();
    setCountdown(null);
  }, []);

  // Idle watchdog; on the last screen it is simply the auto-close.
  useEffect(() => {
    lastActivityRef.current = Date.now();
    const id = setInterval(() => {
      const idle = Date.now() - lastActivityRef.current;
      if (step === 'done') {
        if (idle > DONE_CLOSE_S * 1000) onClose();
        return;
      }
      if (busy) return;
      const left = COUNTDOWN_S - Math.floor((idle - IDLE_MS) / 1000);
      if (idle < IDLE_MS) return;
      if (left <= 0) onClose();
      else setCountdown(left);
    }, 500);
    return () => clearInterval(id);
  }, [step, busy, onClose]);

  const trimmedName = name.trim();
  const emailOk = validEmail(email);
  const suggestion = step === 'details' && field === 'email' ? suggestEmail(email) : null;

  const goNext = useCallback(() => {
    if (field === 'name') { setField('email'); return; }
    if (validEmail(email)) setStep('confirm');
  }, [field, email]);

  const submit = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onSubmit({ name: trimmedName, email, lang });
      setStep('done');
    } catch (err) {
      console.error('Capture was not sent:', err);
      setStep('failed');
    } finally {
      setBusy(false);
      lastActivityRef.current = Date.now();
    }
  }, [busy, onSubmit, trimmedName, email, lang]);

  // A physical keyboard types into the form and never reaches the artwork's
  // shortcuts (capture phase + stopPropagation; App also checks for the flow).
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      e.stopPropagation();
      touch();
      if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
      if (step === 'details') {
        if (e.key === 'Tab') { e.preventDefault(); setField((f) => (f === 'name' ? 'email' : 'name')); return; }
        if (e.key === 'Backspace' || e.key === 'Enter' || e.key.length === 1) {
          e.preventDefault();
          keyboardRef.current?.press(e.key);
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (step === 'preview') setStep('details');
        else if (step === 'confirm' || step === 'failed') submit();
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [step, onClose, submit, touch]);

  const langToggle = (
    <div className="cf-lang" role="group" aria-label="Language">
      <button type="button" className={lang === 'en' ? 'on' : ''} onClick={() => setLang('en')}>English</button>
      <button type="button" className={lang === 'zh' ? 'on' : ''} onClick={() => setLang('zh')}>中文</button>
    </div>
  );

  const renderField = (id, label, value, hint) => (
    <div
      className={`cf-field${field === id ? ' active' : ''}`}
      role="textbox"
      aria-label={label}
      onPointerDown={() => setField(id)}
    >
      <span className="cf-label">{label}{hint ? <em> · {hint}</em> : null}</span>
      <span className={`cf-value${value.length > 34 ? ' cf-tiny' : value.length > 22 ? ' cf-small' : ''}`}>
        {value}
        {field === id && composing ? <u>{composing}</u> : null}
        {field === id ? <i className="cf-caret" /> : null}
      </span>
    </div>
  );

  return (
    <div
      className={`capture-flow cf-step-${step}`}
      lang={lang === 'zh' ? 'zh-Hans' : 'en'}
      onPointerDown={touch}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="cf-top">
        {step === 'preview' || step === 'details' ? langToggle : <span />}
        {step !== 'done' && (
          <button type="button" className="cf-close" aria-label={t.back} onClick={onClose}>✕</button>
        )}
      </div>

      {step === 'preview' && (
        <div className="cf-body cf-preview">
          <h2>{t.previewTitle}</h2>
          <Picture className="cf-picture" canvas={shot.canvas} maxSide={2048} />
          <div className="cf-actions">
            <button type="button" className="cf-btn" onClick={onClose}>{t.again}</button>
            <button type="button" className="cf-btn" onClick={onSave}>{t.save}</button>
            <button type="button" className="cf-btn primary" onClick={() => setStep('details')}>{t.send}</button>
          </div>
        </div>
      )}

      {step === 'details' && (
        <div className="cf-body cf-details">
          <div className="cf-form">
            <Picture className="cf-thumb" canvas={shot.canvas} maxSide={640} />
            <div className="cf-fields">
              {renderField('name', t.name, name, t.nameHint)}
              {renderField('email', t.email, email)}
              {suggestion ? (
                <button type="button" className="cf-suggest" onPointerDown={(e) => { e.preventDefault(); setEmail(suggestion); }}>
                  {t.didYouMean} <b>{suggestion}</b>?
                </button>
              ) : (
                <p className="cf-consent">{t.consent}</p>
              )}
            </div>
          </div>
          <ScreenKeyboard
            ref={keyboardRef}
            mode={field}
            lang={lang}
            value={field === 'name' ? name : email}
            onChange={field === 'name' ? setName : setEmail}
            onNext={goNext}
            onComposing={setComposing}
            pinyinTable={pinyinTable}
            nextLabel={t.next}
            nextDisabled={field === 'email' && !emailOk}
          />
        </div>
      )}

      {step === 'confirm' && (
        <div className="cf-body cf-confirm">
          <h2>{t.confirmTitle}</h2>
          {trimmedName && <p className="cf-big-name">{trimmedName}</p>}
          <p className="cf-big-email">{email}</p>
          <div className="cf-actions">
            <button type="button" className="cf-btn" disabled={busy} onClick={() => { setField('email'); setStep('details'); }}>{t.fix}</button>
            <button type="button" className="cf-btn primary" disabled={busy} onClick={submit}>{busy ? t.sending : t.confirmSend}</button>
          </div>
        </div>
      )}

      {step === 'done' && (
        <div className="cf-body cf-done">
          <h2>{t.doneTitle}</h2>
          <p>{t.doneText}</p>
          <div className="cf-actions">
            <button type="button" className="cf-btn primary" onClick={onClose}>{t.close}</button>
          </div>
        </div>
      )}

      {step === 'failed' && (
        <div className="cf-body cf-error">
          <h2>{t.failedTitle}</h2>
          <p>{t.failedText}</p>
          <p className="cf-big-email">{email}</p>
          <div className="cf-actions">
            <button type="button" className="cf-btn" disabled={busy} onClick={() => { setField('email'); setStep('details'); }}>{t.fix}</button>
            <button type="button" className="cf-btn" disabled={busy} onClick={onSave}>{t.save}</button>
            <button type="button" className="cf-btn primary" disabled={busy} onClick={submit}>{busy ? t.sending : t.retry}</button>
          </div>
        </div>
      )}

      {step === 'error' && (
        <div className="cf-body cf-error">
          <h2>{t.errorTitle}</h2>
          <p>{t.errorText}</p>
          <div className="cf-actions">
            <button type="button" className="cf-btn primary" onClick={onClose}>{t.back}</button>
          </div>
        </div>
      )}

      {countdown !== null && step !== 'done' && (
        <div className="cf-idle" onPointerDown={touch}>
          <p>{t.idle(countdown)}</p>
          <button type="button" className="cf-btn primary">{t.stay}</button>
        </div>
      )}
    </div>
  );
}
