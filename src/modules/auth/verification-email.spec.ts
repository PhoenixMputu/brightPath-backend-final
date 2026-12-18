import {
  loginCodeEmail,
  passwordChangedEmail,
  passwordResetCodeEmail,
  verificationEmail,
} from './verification-email.js';

describe('verificationEmail', () => {
  it('puts the code and its validity in both bodies', () => {
    const email = verificationEmail('Victory', '042137');

    expect(email.subject).toContain('042137');
    for (const body of [email.text, email.html]) {
      expect(body).toContain('042137');
      expect(body).toContain('10 minutes');
      expect(body).toContain('Victory');
    }
  });

  it('escapes the first name in the HTML body', () => {
    const { html } = verificationEmail('<img src=x onerror=alert(1)>', '1');

    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('loginCodeEmail', () => {
  it('puts the sign-in code and its validity in both bodies', () => {
    const email = loginCodeEmail('Victory', '042137');

    expect(email.subject).toBe('Your BrightPath sign-in code: 042137');
    for (const body of [email.text, email.html]) {
      expect(body).toContain('sign-in code is');
      expect(body).toContain('042137');
      expect(body).toContain('10 minutes');
      expect(body).toContain('Victory');
    }
  });

  it('escapes the first name in the HTML body', () => {
    const { html } = loginCodeEmail('<b>x</b>', '1');
    expect(html).not.toContain('<b>');
  });
});

describe('passwordResetCodeEmail', () => {
  it('puts the reset code and its validity in both bodies', () => {
    const email = passwordResetCodeEmail('Victory', '042137');

    expect(email.subject).toBe('Your BrightPath password reset code: 042137');
    for (const body of [email.text, email.html]) {
      expect(body).toContain('password reset code is');
      expect(body).toContain('042137');
      expect(body).toContain('10 minutes');
      expect(body).toContain('Victory');
    }
  });
});

describe('passwordChangedEmail', () => {
  it('tells the user the password changed and what to do if it was not them', () => {
    const email = passwordChangedEmail('Victory');

    expect(email.subject).toBe('Your BrightPath password has been changed');
    for (const body of [email.text, email.html]) {
      expect(body).toContain('Victory');
      expect(body).toContain('signed out on every device');
      expect(body).toContain('If you did not do this');
    }
  });

  it('escapes the first name in the HTML body', () => {
    const { html } = passwordChangedEmail('<b>x</b>');
    expect(html).not.toContain('<b>');
  });
});
