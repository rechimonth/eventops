import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Button, Text, TextInput, View } from 'react-native';
import { useAuth } from '../auth/AuthProvider';
import {
  addEventMember,
  fetchEventMembersWithCache,
  flushMembersOutbox,
  inviteEventMemberByEmail,
  pendingMemberOpsCount,
  removeEventMember,
  setEventMemberRole,
} from '../lib/membersClient';
import {
  createEventInvitation,
  invitationLink,
  listPendingInvitations,
  revokeEventInvitation,
  type PendingInvitation,
} from '../lib/invitationsClient';
import { normalizeEmail } from '../lib/inviteMember';
import {
  canRemoveMember,
  isSelf,
  memberRoleLabel,
  parseMemberUserId,
  shortUserId,
  sortMembers,
  type EventMember,
} from '../lib/members';
import type { MemberRole } from '../lib/team';
import { useLiveDB } from './LiveProvider';

// HITO 21: gestión de colaboradores. `event_members` es plano de control y no se
// sincroniza con WatermelonDB, así que esta pantalla habla directo con Supabase:
// requiere conexión, mientras el resto de la app sigue offline-first.

const inputStyle = {
  borderWidth: 1,
  borderColor: '#334',
  padding: 8,
  marginVertical: 4,
  color: '#E6EDF3',
} as const;

export function LiveMembersPanel() {
  const { eventId, events } = useLiveDB();
  const { session } = useAuth();
  const currentUserId: string | null = session?.user?.id ?? null;

  const event = events.find((e) => e.id === eventId);
  const isOwner = !!event && !!currentUserId && event.ownerId === currentUserId;

  const [members, setMembers] = useState<EventMember[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviteId, setInviteId] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<MemberRole>('staff');
  // HITO 30: si la plantilla viene de la copia offline, las acciones que
  // escriben (invitar/rol/quitar) se deshabilitan: el plano de control exige
  // conexión y aquí solo hay una lectura guardada.
  const [fromCache, setFromCache] = useState(false);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  // HITO 35: cambios de rol/baja guardados sin conexión, pendientes de envío.
  const [pendingOps, setPendingOps] = useState(0);
  // HITO 33: invitaciones para personas sin cuenta.
  const [pending, setPending] = useState<PendingInvitation[]>([]);
  const [pendingEmail, setPendingEmail] = useState('');
  const [createdLink, setCreatedLink] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!eventId) {
      setMembers([]);
      setFromCache(false);
      setCachedAt(null);
      setPendingOps(0);
      return;
    }
    setLoading(true);
    setError(null);
    // HITO 35: al abrir el panel (o al reconectar) drenamos los cambios de rol y
    // baja que quedaron encolados sin conexión antes de leer la plantilla, para
    // que la lectura refleje lo ya aplicado. Un fallo de drenaje no rompe la
    // lectura: la cola queda para el próximo intento.
    try {
      await flushMembersOutbox();
    } catch {
      // best-effort: la cola se reintenta en el próximo reload
    }
    try {
      const result = await fetchEventMembersWithCache(eventId);
      setMembers(sortMembers(result.members));
      setFromCache(result.fromCache);
      setCachedAt(result.fromCache ? result.savedAt ?? null : null);
    } catch (e) {
      setMembers([]);
      setFromCache(false);
      setCachedAt(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      try {
        setPendingOps(await pendingMemberOpsCount(eventId));
      } catch {
        setPendingOps(0);
      }
      setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const reloadPending = useCallback(async () => {
    if (!eventId || !isOwner) {
      setPending([]);
      return;
    }
    try {
      setPending(await listPendingInvitations(eventId));
    } catch (e) {
      setPending([]);
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [eventId, isOwner]);

  useEffect(() => {
    void reloadPending();
  }, [reloadPending]);

  const run = async (
    key: string,
    action: () => Promise<unknown>,
    success?: string,
  ): Promise<boolean> => {
    setError(null);
    setNotice(null);
    setBusy(key);
    try {
      const result = await action();
      // HITO 35: si el cambio se guardó sin conexión, el aviso lo dice en vez de
      // fingir que ya se aplicó en el servidor.
      const queued = !!result && typeof result === 'object' && (result as { queued?: boolean }).queued;
      if (queued) {
        setNotice('Sin conexión: el cambio se enviará al reconectar');
      } else if (success) {
        setNotice(success);
      }
      await reload();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  if (!eventId) return null;

  const onInvite = async () => {
    if (fromCache) {
      setError('Necesitás conexión para invitar colaboradores');
      return;
    }
    const parsed = parseMemberUserId(inviteId);
    if (!parsed) {
      setError('El ID de usuario no es un UUID válido');
      return;
    }
    if (currentUserId && parsed === currentUserId) {
      setError('No podés invitarte a vos mismo');
      return;
    }
    if (members.some((m) => m.userId === parsed)) {
      setError('Ese usuario ya es colaborador');
      return;
    }
    const ok = await run(
      'invite',
      () => addEventMember(eventId, parsed, inviteRole),
      'Colaborador agregado',
    );
    if (ok) setInviteId('');
  };

  const onInviteByEmail = async () => {
    if (fromCache) {
      setError('Necesitás conexión para invitar colaboradores');
      return;
    }
    const email = normalizeEmail(inviteEmail);
    if (!email) {
      setError('Email inválido');
      return;
    }
    const ok = await run(
      'invite-email',
      async () => {
        await inviteEventMemberByEmail(eventId, email, inviteRole);
      },
      'Colaborador agregado',
    );
    if (ok) setInviteEmail('');
  };

  // HITO 33: invitación para quien todavía no tiene cuenta. Se crea un token y
  // se muestra el enlace para compartir; la persona lo abre al registrarse.
  const onCreatePending = async () => {
    if (fromCache) {
      setError('Necesitás conexión para invitar');
      return;
    }
    setBusy('pending');
    setError(null);
    setNotice(null);
    setCreatedLink(null);
    try {
      const created = await createEventInvitation(eventId, pendingEmail, inviteRole);
      setCreatedLink(invitationLink(created.token));
      setPendingEmail('');
      setNotice('Invitación creada: compartí el enlace');
      setPending(await listPendingInvitations(eventId));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const onRevokePending = async (id: string) => {
    setBusy(`revoke:${id}`);
    setError(null);
    setNotice(null);
    try {
      await revokeEventInvitation(id);
      setPending(await listPendingInvitations(eventId));
      setNotice('Invitación revocada');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>COLABORADORES</Text>
      <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#888' }}>
        Control de acceso. Los cambios de rol y las bajas funcionan sin conexión y
        se envían al reconectar; invitar requiere conexión.
      </Text>

      {loading ? <ActivityIndicator /> : null}
      {fromCache ? (
        <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#D29922' }}>
          🟡 Sin conexión · mostrando copia guardada
          {cachedAt ? ` (${new Date(cachedAt).toLocaleString()})` : ''}.
        </Text>
      ) : null}
      {pendingOps > 0 ? (
        <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#D29922' }}>
          ⏳ {pendingOps} cambio{pendingOps === 1 ? '' : 's'} pendiente
          {pendingOps === 1 ? '' : 's'} de envío
        </Text>
      ) : null}
      {error ? (
        <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>{error}</Text>
      ) : null}
      {notice ? (
        <Text style={{ fontFamily: 'monospace', color: '#3FB950' }}>{notice}</Text>
      ) : null}

      {!loading && members.length === 0 ? (
        <Text style={{ fontFamily: 'monospace' }}>Sin colaboradores</Text>
      ) : null}

      {members.map((member) => {
        const self = isSelf(member, currentUserId);
        const canRemove = canRemoveMember(isOwner, self);
        const nextRole: MemberRole = member.role === 'manager' ? 'staff' : 'manager';
        return (
          <View key={member.userId} style={{ marginVertical: 4 }}>
            <Text style={{ fontFamily: 'monospace' }}>
              {shortUserId(member.userId)} · {memberRoleLabel(member.role)}
              {self ? ' · vos' : ''}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              {isOwner ? (
                <Button
                  title={nextRole === 'manager' ? 'Hacer gestor' : 'Hacer staff'}
                  disabled={busy !== null}
                  onPress={() =>
                    run(
                      `role:${member.userId}`,
                      () => setEventMemberRole(eventId, member.userId, nextRole),
                      'Rol actualizado',
                    )
                  }
                />
              ) : null}
              {canRemove ? (
                <Button
                  title={self ? 'Salir del evento' : 'Quitar'}
                  disabled={busy !== null}
                  onPress={() =>
                    run(
                      `del:${member.userId}`,
                      () => removeEventMember(eventId, member.userId),
                      self ? 'Saliste del evento' : 'Colaborador quitado',
                    )
                  }
                />
              ) : null}
            </View>
          </View>
        );
      })}

      {isOwner ? (
        <View style={{ marginTop: 8 }}>
          <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>
            Invitar por email
          </Text>
          <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#888' }}>
            La persona debe tener una cuenta creada con ese email.
          </Text>
          <TextInput
            placeholder="nombre@dominio.com"
            value={inviteEmail}
            onChangeText={setInviteEmail}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            style={inputStyle}
          />
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <Button
              title={inviteRole === 'staff' ? '✓ Staff' : 'Staff'}
              onPress={() => setInviteRole('staff')}
            />
            <Button
              title={inviteRole === 'manager' ? '✓ Gestor' : 'Gestor'}
              onPress={() => setInviteRole('manager')}
            />
            <Button
              title="Invitar por email"
              disabled={busy !== null || fromCache || inviteEmail.trim() === ''}
              onPress={onInviteByEmail}
            />
          </View>
        </View>
      ) : null}

      {isOwner ? (
        <View style={{ marginTop: 8 }}>
          <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>
            Invitar por ID de usuario
          </Text>
          <TextInput
            placeholder="UUID del usuario"
            value={inviteId}
            onChangeText={setInviteId}
            autoCapitalize="none"
            autoCorrect={false}
            style={inputStyle}
          />
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <Button
              title={inviteRole === 'staff' ? '✓ Staff' : 'Staff'}
              onPress={() => setInviteRole('staff')}
            />
            <Button
              title={inviteRole === 'manager' ? '✓ Gestor' : 'Gestor'}
              onPress={() => setInviteRole('manager')}
            />
            <Button
              title="Invitar"
              disabled={busy !== null || fromCache || inviteId.trim() === ''}
              onPress={onInvite}
            />
          </View>
        </View>
      ) : (
        <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#888' }}>
          Solo el propietario puede invitar o cambiar roles.
        </Text>
      )}

      {isOwner ? (
        <View style={{ marginTop: 8 }}>
          <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>
            Invitar a alguien sin cuenta
          </Text>
          <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#888' }}>
            Se genera un enlace. La persona lo abre con la cuenta de ese email y
            queda como colaboradora.
          </Text>
          <TextInput
            placeholder="nombre@dominio.com"
            value={pendingEmail}
            onChangeText={setPendingEmail}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            style={inputStyle}
          />
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <Button
              title={inviteRole === 'staff' ? '✓ Staff' : 'Staff'}
              onPress={() => setInviteRole('staff')}
            />
            <Button
              title={inviteRole === 'manager' ? '✓ Gestor' : 'Gestor'}
              onPress={() => setInviteRole('manager')}
            />
            <Button
              title="Crear enlace"
              disabled={busy !== null || fromCache || pendingEmail.trim() === ''}
              onPress={onCreatePending}
            />
          </View>

          {createdLink ? (
            <Text selectable style={{ fontFamily: 'monospace', fontSize: 12, marginTop: 4 }}>
              Enlace: {createdLink}
            </Text>
          ) : null}

          {pending.length === 0 ? (
            <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#888' }}>
              Sin invitaciones pendientes
            </Text>
          ) : (
            pending.map((inv) => (
              <View key={inv.id} style={{ marginVertical: 4 }}>
                <Text style={{ fontFamily: 'monospace', fontSize: 12 }}>
                  {inv.email} · {memberRoleLabel(inv.role)} · vence{' '}
                  {new Date(inv.expiresAt).toLocaleDateString()}
                </Text>
                <Button
                  title="Revocar"
                  disabled={busy !== null || fromCache}
                  onPress={() => void onRevokePending(inv.id)}
                />
              </View>
            ))
          )}
        </View>
      ) : null}
    </View>
  );
}
