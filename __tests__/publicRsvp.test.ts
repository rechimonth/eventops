import {
  buildPublicRsvpUrl,
  fetchPublicInvitation,
  PublicRsvpError,
  submitPublicRsvp,
} from '../src/lib/publicRsvp';

function response(
  status: number,
  payload: Record<string, unknown>,
  retryAfter?: string,
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    headers: { get: (name: string) => name.toLowerCase() === 'retry-after' ? retryAfter ?? null : null },
  } as unknown as Response;
}

const fetchStub = (result: Response, capture?: (url: string, init?: RequestInit) => void) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    capture?.(String(input), init);
    return result;
  }) as typeof fetch;

describe('public RSVP', () => {
  it('loads only the allowlisted event and guest display fields by capability', async () => {
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    const invitation = await fetchPublicInvitation('a1b2c3d4', {
      baseUrl: 'https://api.eventops.example/',
      fetchImpl: fetchStub(response(200, {
        ok: true,
        invitation: {
          guestName: 'Invitada Demo',
          eventName: 'Evento Demo',
          eventDate: '2027-04-10T18:00:00.000Z',
          venue: 'Salón',
          tableId: 'M2',
          rsvpStatus: 'confirmed',
          phone: '+54 11 5555 1234',
          dietary: 'dato privado',
          inviteSlug: 'secret-capability',
        },
      }), (url, init) => {
        requestUrl = url;
        requestInit = init;
      }),
    });

    expect(requestUrl).toBe('https://api.eventops.example/rsvp/a1b2c3d4');
    expect(requestInit?.method).toBe('GET');
    expect(invitation).toEqual({
      guestName: 'Invitada Demo',
      eventName: 'Evento Demo',
      eventDate: '2027-04-10T18:00:00.000Z',
      venue: 'Salón',
      tableId: 'M2',
      rsvpStatus: 'confirmed',
    });
    expect(Object.keys(invitation).sort()).toEqual([
      'eventDate', 'eventName', 'guestName', 'rsvpStatus', 'tableId', 'venue',
    ]);
    expect(JSON.stringify(invitation)).not.toContain('5555');
    expect(JSON.stringify(invitation)).not.toContain('dato privado');
    expect(JSON.stringify(invitation)).not.toContain('secret-capability');
  });

  it('does not fetch malformed public invitation slugs', async () => {
    const fetchImpl = jest.fn();
    await expect(
      fetchPublicInvitation('../private', {
        baseUrl: 'https://api.eventops.example',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'invalid_link' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps an unknown invitation capability to not_found', async () => {
    await expect(
      fetchPublicInvitation('a1b2c3d4', {
        baseUrl: 'https://api.eventops.example',
        fetchImpl: fetchStub(response(404, { ok: false })),
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('preserves rate limit retry metadata while reading invitation details', async () => {
    await expect(
      fetchPublicInvitation('a1b2c3d4', {
        baseUrl: 'https://api.eventops.example',
        fetchImpl: fetchStub(response(429, { error: 'rate_limited' }, '11')),
      }),
    ).rejects.toMatchObject({ code: 'rate_limited', retryAfterSeconds: 11 });
  });

  it('rejects malformed detail payloads instead of silently displaying them', async () => {
    await expect(
      fetchPublicInvitation('a1b2c3d4', {
        baseUrl: 'https://api.eventops.example',
        fetchImpl: fetchStub(response(200, {
          ok: true,
          invitation: {
            guestName: 'Invitada Demo',
            eventName: 'Evento Demo',
            eventDate: 'not-a-date',
            venue: null,
            tableId: null,
            rsvpStatus: 'admin',
          },
        })),
      }),
    ).rejects.toMatchObject({ code: 'temporarily_unavailable' });
  });

  it('builds a URL only from a valid capability slug and an HTTPS base', () => {
    expect(buildPublicRsvpUrl('a1b2c3d4', 'https://eventops.example/rsvp/')).toBe(
      'https://eventops.example/rsvp/a1b2c3d4',
    );
    expect(() => buildPublicRsvpUrl('bad', 'https://eventops.example/rsvp')).toThrow(PublicRsvpError);
    expect(() => buildPublicRsvpUrl('a1b2c3d4', 'http://eventops.example/rsvp')).toThrow(PublicRsvpError);
  });

  it('posts only the guest capability, RSVP choice and optional dietary note', async () => {
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    await submitPublicRsvp(
      { slug: 'a1b2c3d4', status: 'confirmed', dietary: '  vegetariano  ' },
      {
        baseUrl: 'https://api.eventops.example/',
        fetchImpl: fetchStub(response(200, { ok: true }), (url, init) => {
          requestUrl = url;
          requestInit = init;
        }),
      },
    );

    expect(requestUrl).toBe('https://api.eventops.example/rsvp');
    expect(requestInit?.method).toBe('POST');
    expect(requestInit?.headers).toEqual({ 'Content-Type': 'application/json', Accept: 'application/json' });
    expect(JSON.parse(String(requestInit?.body))).toEqual({
      slug: 'a1b2c3d4',
      status: 'confirmed',
      dietary: 'vegetariano',
    });
  });

  it('does not send malformed slugs to the backend', async () => {
    const fetchImpl = jest.fn();
    await expect(
      submitPublicRsvp(
        { slug: '../private', status: 'confirmed' },
        { baseUrl: 'https://api.eventops.example', fetchImpl: fetchImpl as unknown as typeof fetch },
      ),
    ).rejects.toMatchObject({ code: 'invalid_link' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps missing/expired invitation capabilities to a safe message', async () => {
    await expect(
      submitPublicRsvp(
        { slug: 'a1b2c3d4', status: 'declined' },
        { baseUrl: 'https://api.eventops.example', fetchImpl: fetchStub(response(404, { ok: false })) },
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('honours rate-limit retry metadata without assuming the request succeeded', async () => {
    await expect(
      submitPublicRsvp(
        { slug: 'a1b2c3d4', status: 'confirmed' },
        {
          baseUrl: 'https://api.eventops.example',
          fetchImpl: fetchStub(response(429, { error: 'rate_limited' }, '17')),
        },
      ),
    ).rejects.toMatchObject({ code: 'rate_limited', retryAfterSeconds: 17 });
  });

  it('does not report a success if backend dependencies are unavailable', async () => {
    await expect(
      submitPublicRsvp(
        { slug: 'a1b2c3d4', status: 'confirmed' },
        {
          baseUrl: 'https://api.eventops.example',
          fetchImpl: fetchStub(response(503, { error: 'temporarily_unavailable' })),
        },
      ),
    ).rejects.toMatchObject({ code: 'temporarily_unavailable' });
  });

  it('rejects oversized dietary notes before making a request', async () => {
    const fetchImpl = jest.fn();
    await expect(
      submitPublicRsvp(
        { slug: 'a1b2c3d4', status: 'confirmed', dietary: 'x'.repeat(201) },
        { baseUrl: 'https://api.eventops.example', fetchImpl: fetchImpl as unknown as typeof fetch },
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
