// Builds and sends the email that carries a visitor's capture.
// Settings come from environment variables set in Netlify, never the repo:
//   GMAIL_USER, GMAIL_APP_PASSWORD   the show's mailbox and its app password
//   MAIL_FROM_NAME                   optional sender name (default "Net Art")
//   SMTP_HOST, SMTP_PORT             optional, for another SMTP provider

import nodemailer from 'nodemailer';

const user = () => (process.env.GMAIL_USER || '').trim();
// Google shows app passwords in groups of four with spaces between them.
const pass = () => (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');

export function mailConfigured() {
  return Boolean(user() && pass());
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const TEXT = {
  en: {
    subject: (show) => `Your picture from ${show}`,
    hello: (name) => (name ? `Hi ${name},` : 'Hi,'),
    body: 'Here is the picture you made at the installation. It is attached to this email.',
    thanks: 'Thank you for painting with us.',
  },
  zh: {
    subject: (show) => `你在 ${show} 创作的图片`,
    hello: (name) => (name ? `${name}，你好：` : '你好：'),
    body: '这是你在装置现场创作的图片，已作为附件随信附上。',
    thanks: '感谢你的参与。',
  },
};

// Pure: the message as nodemailer options. Kept apart from the transport so
// it can be checked without a mailbox.
export function buildMessage(rec, imageBytes) {
  const show = (process.env.MAIL_FROM_NAME || 'Net Art').trim();
  const t = TEXT[rec.lang] || TEXT.en;
  const lines = [t.hello(rec.name), t.body, t.thanks];
  return {
    from: { name: show, address: user() },
    to: rec.email,
    subject: t.subject(show),
    text: lines.join('\n\n'),
    html: `<div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:16px;line-height:1.5;color:#18181b">${
      lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')
    }</div>`,
    attachments: [{
      filename: 'netart.jpg',
      content: Buffer.from(imageBytes),
      contentType: 'image/jpeg',
    }],
  };
}

export async function sendCaptureMail(rec, imageBytes) {
  const port = Number(process.env.SMTP_PORT) || 465;
  const transport = nodemailer.createTransport({
    host: (process.env.SMTP_HOST || 'smtp.gmail.com').trim(),
    port,
    secure: port === 465,
    auth: { user: user(), pass: pass() },
    // Short enough that a stuck connection cannot outlive the function.
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 15000,
  });
  try {
    return await transport.sendMail(buildMessage(rec, imageBytes));
  } finally {
    transport.close();
  }
}
