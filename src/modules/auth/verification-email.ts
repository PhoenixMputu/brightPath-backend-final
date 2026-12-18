import { OTP_TTL_SECONDS } from './otp.service.js';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

export interface CodeEmail {
  subject: string;
  html: string;
  text: string;
}

/** Subject and bodies of the email that carries the registration code. */
export function verificationEmail(firstName: string, code: string): CodeEmail {
  return codeEmail(firstName, code, {
    subject: 'Your BrightPath verification code',
    intro: 'Your BrightPath verification code is',
    footer:
      'If you did not create a BrightPath account, you can ignore this email.',
  });
}

/** Subject and bodies of the email that carries a sign-in code. */
export function loginCodeEmail(firstName: string, code: string): CodeEmail {
  return codeEmail(firstName, code, {
    subject: 'Your BrightPath sign-in code',
    intro: 'Your BrightPath sign-in code is',
    footer:
      'If you did not try to sign in, someone may know your password: change it as soon as possible.',
  });
}

/** Subject and bodies of the email that carries a password reset code. */
export function passwordResetCodeEmail(
  firstName: string,
  code: string,
): CodeEmail {
  return codeEmail(firstName, code, {
    subject: 'Your BrightPath password reset code',
    intro: 'Your BrightPath password reset code is',
    footer:
      'If you did not ask to reset your password, you can ignore this email: your password has not changed.',
  });
}

/** Subject and bodies of the email that confirms a password change. */
export function passwordChangedEmail(firstName: string): CodeEmail {
  const name = escapeHtml(firstName);
  const lines = [
    'Your BrightPath password has just been changed, and you have been signed out on every device.',
    'If you did not do this, reset your password at once and contact us.',
  ];
  return {
    subject: 'Your BrightPath password has been changed',
    text: [`Hello ${firstName},`, '', ...lines].join('\n'),
    html: `<!doctype html>
<html>
  <body style="font-family: Arial, sans-serif; color: #1f2937;">
    <p>Hello ${name},</p>
    <p>${lines[0]}</p>
    <p style="color: #6b7280;">${lines[1]}</p>
  </body>
</html>`,
  };
}

function codeEmail(
  firstName: string,
  code: string,
  copy: { subject: string; intro: string; footer: string },
): CodeEmail {
  const minutes = OTP_TTL_SECONDS / 60;
  const name = escapeHtml(firstName);
  return {
    subject: `${copy.subject}: ${code}`,
    text: [
      `Hello ${firstName},`,
      '',
      `${copy.intro} ${code}.`,
      `It expires in ${minutes} minutes.`,
      '',
      copy.footer,
    ].join('\n'),
    html: `<!doctype html>
<html>
  <body style="font-family: Arial, sans-serif; color: #1f2937;">
    <p>Hello ${name},</p>
    <p>${copy.intro}:</p>
    <p style="font-size: 28px; font-weight: bold; letter-spacing: 6px;">${code}</p>
    <p>It expires in ${minutes} minutes.</p>
    <p style="color: #6b7280;">${copy.footer}</p>
  </body>
</html>`,
  };
}
