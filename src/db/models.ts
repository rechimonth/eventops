import { Model } from '@nozbe/watermelondb';
import { field, date, readonly } from '@nozbe/watermelondb/decorators';
import { encryptedField } from './encryptedField';

// Modelos WatermelonDB. Deben reflejar exactamente src/db/watermelonSchema.ts.
// `last_write_at` se mantiene numérico (reloj LWW en ms); created/updated son
// fechas para la UI.
// HITO 54: las columnas con PII usan `@encryptedField` — se guardan selladas en
// `_raw` y se abren al leer. La UI no cambia.

export class EventModel extends Model {
  static table = 'events';
  @field('owner_id') ownerId!: string;
  @field('name') name!: string;
  @date('event_date') eventDate!: Date;
  @encryptedField('venue', 'events') venue?: string;
  @field('venue_lat') venueLat?: number;
  @field('venue_lng') venueLng?: number;
  @field('mode') mode!: string;
  @field('guest_count') guestCount!: number;
  @field('is_deleted') isDeleted!: boolean;
  @field('last_write_at') lastWriteAt!: number;
  @field('last_writer') lastWriter?: string;
  @readonly @date('created_at') createdAt!: Date;
  @readonly @date('updated_at') updatedAt!: Date;
}

export class GuestModel extends Model {
  static table = 'guests';
  @field('event_id') eventId!: string;
  @encryptedField('full_name', 'guests') fullName!: string;
  @encryptedField('phone', 'guests') phone?: string;
  @encryptedField('invite_slug', 'guests') inviteSlug?: string;
  @field('rsvp_status') rsvp!: string;
  @encryptedField('dietary', 'guests') dietary?: string;
  @field('table_id') tableId?: string | null;
  @field('source') source?: string;
  @field('is_deleted') isDeleted!: boolean;
  @field('last_write_at') lastWriteAt!: number;
  @field('last_writer') lastWriter?: string;
  @readonly @date('created_at') createdAt!: Date;
  @readonly @date('updated_at') updatedAt!: Date;
}

export class ProviderModel extends Model {
  static table = 'providers';
  @field('event_id') eventId!: string;
  @field('category') category!: string;
  @field('name') name!: string;
  @encryptedField('phone', 'providers') phone?: string;
  @field('status') status!: string;
  @field('scheduled_at') scheduledAt?: number;
  @field('duration_min') durationMin!: number;
  @field('depends_on') dependsOn?: string;
  @field('qr_token') qrToken!: string;
  @field('is_deleted') isDeleted!: boolean;
  @field('last_write_at') lastWriteAt!: number;
  @field('last_writer') lastWriter?: string;
  @readonly @date('created_at') createdAt!: Date;
  @readonly @date('updated_at') updatedAt!: Date;
}

export class BudgetItemModel extends Model {
  static table = 'budget_items';
  @field('event_id') eventId!: string;
  @field('concept') concept!: string;
  @field('amount') amount!: number;
  @field('tax_rate') taxRate!: number;
  @field('is_deleted') isDeleted!: boolean;
  @field('last_write_at') lastWriteAt!: number;
  @field('last_writer') lastWriter?: string;
  @readonly @date('created_at') createdAt!: Date;
  @readonly @date('updated_at') updatedAt!: Date;
}

export class TimelineNodeModel extends Model {
  static table = 'timeline_nodes';
  @field('event_id') eventId!: string;
  @field('provider_id') providerId?: string;
  @field('title') title!: string;
  @field('starts_at') startsAt!: number;
  @field('ends_at') endsAt!: number;
  @field('sort_order') sortOrder!: number;
  @field('is_deleted') isDeleted!: boolean;
  @field('last_write_at') lastWriteAt!: number;
  @field('last_writer') lastWriter?: string;
  @readonly @date('created_at') createdAt!: Date;
  @readonly @date('updated_at') updatedAt!: Date;
}

// Bitácora de auditoría: la escribe el trigger de Postgres, el cliente solo la
// lee. `diff` es jsonb remoto y texto JSON local.
export class AuditLogModel extends Model {
  static table = 'audit_logs';
  @field('event_id') eventId?: string;
  @field('actor') actor!: string;
  @field('action') action!: string;
  @field('entity') entity!: string;
  @field('entity_id') entityId!: string;
  @encryptedField('diff', 'audit_logs') diff?: string;
  @readonly @date('created_at') createdAt!: Date;
  @readonly @date('updated_at') updatedAt!: Date;
}

// Cobros de Mercado Pago: pull-only (los escribe el webhook, nunca la app).
// `mpLastUpdated` se conserva en ms porque es el reloj de Mercado Pago, no una
// fecha de presentación.
export class PaymentModel extends Model {
  static table = 'payments';
  @field('event_id') eventId?: string;
  @field('status') status!: string;
  @field('status_detail') statusDetail?: string;
  @field('amount') amount!: number;
  @field('currency') currency?: string;
  @field('mp_last_updated') mpLastUpdated!: number;
  @readonly @date('received_at') receivedAt!: Date;
  @readonly @date('updated_at') updatedAt!: Date;
}
