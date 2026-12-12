import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import open from 'open';
import { AUTHORIZE_URL, CALLBACK_PORT, REDIRECT_URI, bungieCredentials } from './config.js';
import { resolveCert } from './certs.js';
import { exchangeCode } from './tokens.js';

/**
 * Run the full browser OAuth round-trip and persist the tokens. Opens a
 * localhost HTTPS server on CALLBACK_PORT, sends the user to Bungie's authorize
 * page, and exchanges the returned code. Resolves once tokens are stored.
 *
 * Do not pass `scope` on the authorize URL — Bungie rejects it with
 * `invalid_scope` ("Scope is always configured value"). Scopes come only from
 * the app registration; enable inventory/vault, vendors/advisors, and
 * move/equip there so ProfileRecords/catalysts are available.
 */
export async function runLogin(): Promise<void> {
  const { clientId } = bungieCredentials();
  const state = randomBytes(16).toString('hex');
  const authorizeUrl =
    `${AUTHORIZE_URL}?client_id=${clientId}&response_type=code&state=${state}`;
  const tls = resolveCert();

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error, res: ServerResponse, body: string) => {
      if (settled) return;
      settled = true;
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(page(body));
      server.close();
      reject(err);
    };

    const server = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      const url = new URL(req.url ?? '/', REDIRECT_URI);
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }

      const code = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');
      const oauthError = url.searchParams.get('error');
      const oauthErrorDesc = url.searchParams.get('error_description');

      // Browsers (and cert interstitials) sometimes probe /callback with no
      // query string before the real redirect lands — keep listening.
      if (!code && !oauthError) {
        res.writeHead(400).end(page('<h2>Waiting for Bungie…</h2><p>Complete the login in the other tab.</p>'));
        return;
      }

      if (returnedState !== state) {
        fail(
          new Error('OAuth state mismatch — restart `npm run auth` and use the newly opened login tab.'),
          res,
          '<h2>Auth failed</h2><p>State mismatch. Close extra login tabs and run <code>npm run auth</code> again.</p>',
        );
        return;
      }

      if (oauthError || !code) {
        const detail = [oauthError, oauthErrorDesc].filter(Boolean).join(': ') || 'missing authorization code';
        fail(
          new Error(
            `Bungie OAuth denied (${detail}). On https://www.bungie.net/en/Application ensure redirect URL is exactly ${REDIRECT_URI} and scopes include inventory/vault, vendors/advisors, and move/equip.`,
          ),
          res,
          `<h2>Auth failed</h2><p>${escapeHtml(detail)}</p>`,
        );
        return;
      }

      exchangeCode(code)
        .then(() => {
          if (settled) return;
          settled = true;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(page('<h2>Authenticated ✨</h2><p>Close this tab and return to Ghost.</p>'));
          server.close();
          resolve();
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          res.writeHead(500).end(page(`<h2>Token exchange failed</h2><pre>${escapeHtml(String(err))}</pre>`));
          server.close();
          reject(err);
        });
    });

    server.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    server.listen(CALLBACK_PORT, '127.0.0.1', () => {
      console.error('[ghost] Opening your browser to log in to Bungie…');
      console.error(`[ghost] If it doesn't open, visit:\n${authorizeUrl}`);
      if (!tls.trusted) {
        console.error('[ghost] Your browser will warn about a self-signed certificate — that is expected; proceed past it.');
        console.error('[ghost] To silence it, install mkcert (https://github.com/FiloSottile/mkcert) and run `mkcert -install`.');
      }
      void open(authorizeUrl);
    });
  });
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const page = (body: string) =>
  `<html><head><meta charset="utf-8"></head><body style="font-family:system-ui;padding:2rem">${body}</body></html>`;
