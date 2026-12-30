import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { taskAppIconSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { readAppIcon } from '../src/machine/task-app-icon.js';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const servers: Server[] = [];

async function serve(listener: RequestListener): Promise<number> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, 'localhost', done));
  return (server.address() as AddressInfo).port;
}

const page =
  (head: string, icon: { type: string; body: string | Buffer }): RequestListener =>
  (request, response) => {
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end(`<html><head>${head}</head></html>`);
      return;
    }
    response.setHeader('content-type', icon.type);
    response.end(icon.body);
  };

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

describe('the icon of a running app', () => {
  test('comes from the icon the page names', async () => {
    const port = await serve(
      page('<link href="/logo.svg?v=1&amp;x=2" rel="shortcut icon">', {
        type: 'image/svg+xml',
        body: SVG,
      }),
    );
    const icon = await readAppIcon(port);
    expect(icon).toBe(`data:image/svg+xml;base64,${Buffer.from(SVG).toString('base64')}`);
    expect(taskAppIconSchema.safeParse(icon).success).toBe(true);
  });

  test('can be written into the page itself', async () => {
    const port = await serve(
      page(`<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(SVG)}">`, {
        type: 'text/plain',
        body: '',
      }),
    );
    expect(await readAppIcon(port)).toBe(
      `data:image/svg+xml;base64,${Buffer.from(SVG).toString('base64')}`,
    );
  });

  test('is found behind a redirect inside the app', async () => {
    const port = await serve((request, response) => {
      if (request.url === '/') {
        response.writeHead(302, { location: '/app/' }).end();
      } else if (request.url === '/app/') {
        response.end('<link rel=icon href=logo.svg>');
      } else if (request.url === '/app/logo.svg') {
        response.setHeader('content-type', 'image/svg+xml');
        response.end(SVG);
      } else {
        response.writeHead(404).end();
      }
    });
    expect(await readAppIcon(port)).toMatch(/^data:image\/svg\+xml;base64,/);
  });

  test('is left out when it is missing, too large, not a picture or from another address', async () => {
    let asked = 0;
    const other = await serve((_request, response) => {
      asked += 1;
      response.setHeader('content-type', 'image/svg+xml');
      response.end(SVG);
    });
    const link = '<link rel="icon" href="/logo">';
    const away = `http://localhost:${other}/logo.svg`;
    const ports = await Promise.all([
      serve(page('', { type: 'image/svg+xml', body: SVG })),
      serve(page(link, { type: 'image/png', body: Buffer.alloc(200_000) })),
      serve(page(link, { type: 'text/html', body: SVG })),
      serve(page(`<link rel="icon" href="${away}">`, { type: 'image/svg+xml', body: SVG })),
      serve((_request, response) => void response.writeHead(302, { location: away }).end()),
    ]);
    expect(await Promise.all(ports.map(readAppIcon))).toEqual(ports.map(() => undefined));
    expect(asked).toBe(0);
  });
});
