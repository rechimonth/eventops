import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Button, Text, TextInput, View } from 'react-native';
import { useAuth } from '../auth/AuthProvider';
import {
  addEventMember,
  fetchEventMembers,
  removeEventMember,
  setEventMemberRole,
} from '../lib/membersClient';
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
  const [inviteRole, setInviteRole] = useState<MemberRole>('staff');

  const reload = useCallback(async () => {
    if (!eventId) {
      setMembers([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setMembers(sortMembers(await fetchEventMembers(eventId)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const run = async (
    key: string,
    action: () => Promise<void>,
    success?: string,
  ): Promise<boolean> => {
    setError(null);
    setNotice(null);
    setBusy(key);
    try {
      await action();
      if (success) setNotice(success);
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

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>COLABORADORES</Text>
      <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#888' }}>
        Control de acceso (requiere conexión). El evento y sus datos se comparten por
        sincronización.
      </Text>

      {loading ? <ActivityIndicator /> : null}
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
              disabled={busy !== null || inviteId.trim() === ''}
              onPress={onInvite}
            />
          </View>
        </View>
      ) : (
        <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#888' }}>
          Solo el propietario puede invitar o cambiar roles.
        </Text>
      )}
    </View>
  );
}
