import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useRouter, useSegments } from 'expo-router';
import { supabase } from '../lib/supabase';
import { readPendingInviteState, resolvePostLoginRoute } from '../lib/pendingInvite';
import { applyTenantTransition, defaultTenantDeps } from '../db/localTenant';
import {
  buildTenantIsolationNotice,
  type TenantIsolationNotice,
} from './tenantIsolationNotice';
import { isPublicInvitePath } from '../live/appLinks';

// Auth Flow protegido: Login -> Dashboard (organizador) vs Guest -> Kiosk.
// Sin dependencias circulares: el guard vive solo aquí.
interface AuthContextValue {
  session: any;
  role: string;
  /** HITO 111: por qué no se abrió la sesión, para que el login lo muestre. */
  isolationNotice: TenantIsolationNotice | null;
  dismissIsolationNotice: () => void;
}

const Ctx = createContext<AuthContextValue>({
  session: null,
  role: 'invitado',
  isolationNotice: null,
  dismissIsolationNotice: () => {},
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<any>(null);
  const [isolationNotice, setIsolationNotice] = useState<TenantIsolationNotice | null>(null);
  const router = useRouter();
  const segments = useSegments() as string[];
  const resuming = useRef(false);

  useEffect(() => {
    const deps = defaultTenantDeps();
    // HITO 44: aislar el almacenamiento local ANTES de exponer la sesión. Si la
    // purga del inquilino anterior falla, no se activa la sesión nueva (fail
    // closed): es preferible negar el login a mostrar datos de otra persona.
    const adoptSession = async (next: any) => {
      try {
        await applyTenantTransition(next?.user?.id ?? null, deps);
      } catch (error) {
        console.warn('[auth] aislamiento local falló; no se expone la sesión', error);
        // HITO 111: negar la sesión sin decirlo deja al usuario en un login que
        // nunca avanza. El aviso es la única señal que tiene.
        setIsolationNotice(buildTenantIsolationNotice(error));
        return;
      }
      setIsolationNotice(null);
      setSession(next ?? null);
    };
    supabase.auth.getSession().then(({ data }) => void adoptSession(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => void adoptSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    const inAuth = segments[0] === '(auth)';
    const inGuest = segments[0] === '(guest)';
    // HITO 33: la aceptación de invitación se ve sin sesión (pide login desde la
    // propia pantalla); si no, el guard borraría el token del enlace.
    const inInvite = segments[0] === 'invite';
    // HITO 63: el invitado abre `rsvp/<slug>` sin cuenta; la capability es el
    // slug y la pantalla no lee datos locales ni requiere JWT.
    const inRsvp = segments[0] === 'rsvp';
    // HITO 66: un Universal/App Link abre `/<landing>/<slug>` (ruta catch-all).
    // Sólo se deja pasar sin sesión si de verdad resuelve a una invitación; si
    // no, el invitado vería el login en vez de su pantalla de RSVP.
    const inAppLink = isPublicInvitePath(segments, process.env.EXPO_PUBLIC_INVITE_BASE_URL);
    if (!inAuth) resuming.current = false;
    if (!session && !inAuth && !inGuest && !inInvite && !inRsvp && !inAppLink) {
      router.replace('/(auth)/login' as any);
    }
    if (session && inAuth && !resuming.current) {
      // HITO 34: si el usuario venía de una invitación, retomarla en vez de
      // mandarlo al panel. `resuming` evita dobles navegaciones por el cambio
      // de segmentos que dispara el propio replace.
      resuming.current = true;
      void readPendingInviteState().then((state) => {
        if (state.locked) {
          // HITO 56: el token sigue cifrado en disco; se informa en vez de
          // simular que no había invitación. Reabrir el enlace lo recupera.
          console.warn(
            '[auth] el token de invitación guardado no se pudo descifrar; se conserva en disco',
            state.error?.code ?? 'unknown',
          );
        }
        router.replace(resolvePostLoginRoute(state.token) as any);
      });
    }
  }, [session, segments]);

  return (
    <Ctx.Provider
      value={{
        session,
        role: session ? 'organizador' : 'invitado',
        isolationNotice,
        dismissIsolationNotice: () => setIsolationNotice(null),
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export const useAuth = () => useContext(Ctx);
