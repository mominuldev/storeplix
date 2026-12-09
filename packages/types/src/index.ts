// API contract shared by all TS apps. Mirrors Laravel API Resources in apps/api.
// Change here => change the Laravel resource in the same PR (see docs/api/API-CONVENTIONS.md).

export interface ApiSuccess<T> { data: T; meta?: PaginationMeta | Record<string, unknown> }
/**
 * Value of one `error.details` key on the wire (openapi 1.21.0 `ApiError.details`). Validation errors use `string[]`
 * per field; some codes carry plain values or objects (e.g. 409 `checkout_changed` → `quote`, 409
 * `register_already_open` → `session_id`, 422 `pos_payment_mismatch` → amounts). Narrow with the per-error `*Details`
 * interfaces (Zod at the trust boundary).
 */
export type ApiErrorDetailValue = string[] | string | number | boolean | null | { [key: string]: unknown } | unknown[];
export type ApiErrorDetailsWire = Record<string, ApiErrorDetailValue>;
/** Validation errors put `string[]` per field in `details`; other codes may carry plain values (PHASE-8-8D §5.4). */
export interface ApiError { error: { code: string; message: string; details?: ApiErrorDetailsWire; /** seconds; present on 429 (also sent as Retry-After header) */ retry_after?: number } }
export interface PaginationMeta { current_page: number; per_page: number; total: number; last_page: number }

export interface HealthStatus { status: 'ok'; version: string; time: string }
/** Phase 9a (PHASE-9A §4.2): `GET /health/ready` dependency checks — names and outcomes only, never hosts or messages. */
export type ReadinessCheckName = 'database' | 'redis' | 'queue' | 'storage' | 'gotenberg';
export interface ReadinessCheck { name: ReadinessCheckName; status: 'ok' | 'fail' | 'skipped'; duration_ms: number }
/** 200 `{data: ReadinessStatus}` when every check is ok/skipped; 503 `not_ready` with `details.checks` otherwise. */
export interface ReadinessStatus { status: 'ready'; version: string; time: string; checks: ReadinessCheck[] }

/** Phase 8.3: 'custom' = a tenant-defined role (PHASE-8-3 §8). */
export type TenantRole = 'owner' | 'admin' | 'staff' | 'custom';
export type SystemRoleKey = 'owner' | 'admin' | 'staff';
export interface TenantMembership {
  id: string; name: string; role: TenantRole;
  role_id: string; role_name: string;
  /** Resolved permission set; the API stays the source of truth (PHASE-8-3 §7.1). */
  permissions: PermissionKey[];
}
export interface User {
  id: string; name: string; email: string; phone: string | null; created_at: string;
  password_changed_at: string | null;
  phone_verified_at: string | null;
  /** Present on /auth/me and auth token responses. */
  tenants?: TenantMembership[];
}

export type StoreStatus = 'draft' | 'active' | 'suspended';
export interface Store {
  id: string; tenant_id: string; name: string; slug: string; status: StoreStatus;
  country: string; currency: string;
  business_categories: BusinessCategory[]; name_bn: string | null; timezone: string;
  primary_domain: string | null; created_at: string;
}

export type DomainStatus =
  | 'pending_verification' | 'verification_failed' | 'verified'
  | 'ssl_provisioning' | 'active' | 'expired' | 'suspended';

// ThemeSection / ThemeConfig: see "Theme engine (Phase 3)" below.

/** Public, render-only payload for GET /api/v1/storefront/config. No internal ids beyond store id. */
export interface StorefrontConfig {
  store: {
    id: string; name: string; slug: string; status: 'active' | 'draft'; currency: string;
    /** logo variant w320 (or original while processing) */
    logo_url: string | null;
    /** favicon_32 variant */
    favicon_url: string | null;
    icons?: { apple_touch: string | null; icon_192: string | null; icon_512: string | null };
    /** canonical host */
    primary_host: string;
    /**
     * Phase 6 (P6-15): the primary host, set only when this request's host is not the primary, the request is not a
     * valid preview, and the primary or this host is a custom domain (platform hosts never redirect to a platform
     * primary). The storefront permanently redirects to it. Optional for rolling deploys.
     */
    redirect_host?: string | null;
  };
  /** Public contact only — never the business address. Optional for rolling deploys. */
  contact?: StoreContact;
  social?: SocialLinks;
  /** true only when a valid X-Storefront-Preview token for this store was sent */
  preview: boolean;
  theme: ThemeConfig;
  seo: { title: string; description: string | null; og_image_url: string | null; noindex: boolean };
  /** Optional on the wire for rolling deploys; storefront defaults to empty. */
  navigation?: { main: StorefrontNavMenu; footer: StorefrontNavMenu; help: StorefrontNavMenu };
  /** Media ids referenced by `theme`. */
  media?: Record<string, StorefrontMedia>;
  /** Phase 5. Optional on the wire for rolling deploys. */
  commerce?: StorefrontCommerce;
  /** Phase 8.8e (PHASE-8-8E §9.1): Inbox channels for shoppers; null/absent = no widget, no order Messages card. */
  inbox?: StorefrontInboxConfig | null;
  /**
   * Phase 8.9d (PHASE-8-9D §6.1): pixel IDs only — never a token or secret. null/absent = no tag, no beacon. Always null
   * for Coming soon and preview renders.
   */
  tracking?: StorefrontTrackingConfig | null;
}

export interface PreviewToken { token: string; url: string; /** ISO-8601 */ expires_at: string }


// ---------- Inputs (promoted from api-client/models.ts) ----------
export interface RegisterInput { name: string; email: string; password: string; password_confirmation: string; phone: string }
export interface LoginInput { email: string; password: string }
export interface ForgotPasswordInput { email: string }
export interface ResetPasswordInput { email: string; token: string; password: string; password_confirmation: string }
export interface MessageResponse { message: string }

// ---------- Business categories (decision: ARRAY of codes; replaces Store.business_category) ----------
export const BUSINESS_CATEGORIES = [
  { code: 'fashion', label: 'Fashion' },
  { code: 'beauty', label: 'Beauty' },
  { code: 'kids', label: 'Kids' },
  { code: 'food_grocery', label: 'Food & grocery' },
  { code: 'electronics', label: 'Electronics' },
  { code: 'home', label: 'Home' },
] as const;
export type BusinessCategory = (typeof BUSINESS_CATEGORIES)[number]['code'];

export interface CreateStoreInput {
  name: string; slug: string; country?: string; currency?: string;
  business_categories?: BusinessCategory[]; name_bn?: string | null; timezone?: string;
}



// ---------- Account ----------
export interface UpdateProfileInput { name?: string; email?: string; phone?: string | null; current_password?: string }
export interface ChangePasswordInput { current_password: string; password: string; password_confirmation: string }

// ---------- Staff ----------
/** Legacy input only (PHASE-8-3); prefer role_id. */
export type AssignableRole = 'admin' | 'staff';
export interface StaffMember {
  id: string;                       // tenant_users.id (kind=member) or staff_invitations.id (kind=invitation)
  kind: 'member' | 'invitation';
  user_id: string | null;           // null for invitations
  name: string | null;              // invitation name may be null
  email: string;
  phone: string | null;
  role: TenantRole;
  role_id: string;
  role_name: string;
  status: 'active' | 'invited' | 'expired';
  is_you: boolean;
  invited_by: { id: string; name: string } | null;
  joined_at: string | null;
  expires_at: string | null;        // invitations only
  created_at: string;
}
export interface StaffSeatsMeta { seats_used: number; seats_limit: number | null }
export type InviteStaffInput = { email: string; name?: string | null } & (
  { role_id: string; role?: never } | { role: AssignableRole; role_id?: never }
);
export type UpdateStaffRoleInput = { role_id: string; role?: never } | { role: AssignableRole; role_id?: never };
export interface InvitationPreview {
  tenant_name: string; store_name: string | null; email: string; role: Exclude<TenantRole, 'owner'>; role_name: string;
  invited_by_name: string; expires_at: string; user_exists: boolean;
}
export interface AcceptInvitationInput { name: string; password: string; password_confirmation: string; phone: string }

// ---------- Media ----------
export type MediaPurpose = 'logo' | 'favicon' | 'product_image' | 'page_image';
export type MediaStatus = 'processing' | 'ready' | 'failed';
export interface MediaVariant { key: string; width: number; height: number; mime: string; url: string }
export interface Media {
  id: string; purpose: MediaPurpose; status: MediaStatus; mime: string; size_bytes: number;
  width: number; height: number; alt: string | null;
  url: string;                      // original, absolute
  variants: MediaVariant[];         // empty while processing
  created_at: string;
}
/** Compact reference embedded in other resources. `url` = best display variant (or original while processing). */
export interface MediaRef { id: string; url: string; width: number; height: number; status: MediaStatus }

// ---------- Store settings ----------
export interface SocialLinks { facebook: string | null; instagram: string | null; youtube: string | null; tiktok: string | null }
export interface StoreContact { phone: string | null; email: string | null; whatsapp: string | null; support_hours: string | null }
export interface BusinessAddress {
  street: string | null; division: string | null; district: string | null; area: string | null;
  postcode: string | null; use_for_returns: boolean;
}
export interface StoreSettings {
  store_id: string;
  identity: { name: string; name_bn: string | null; slug: string; primary_domain: string | null; business_categories: BusinessCategory[] };
  branding: { logo: MediaRef | null; favicon: MediaRef | null; primary_color: string; secondary_color: string };
  contact: StoreContact;
  social: SocialLinks;
  address: BusinessAddress;
  /**
   * `currency_locked` (PHASE-8-7 P87-18): true once the store has an order or an expense; a PATCH with a different
   * `region.currency` then → 409 `currency_locked`.
   */
  region: { country: string; currency: string; timezone: string; currency_locked: boolean };
  seo: StoreSeo;
  /** Phase 5 */
  commerce: StoreCommerceSettings;
  updated_at: string;
}
export interface UpdateStoreSettingsInput {
  identity?: Partial<{ name: string; name_bn: string | null; business_categories: BusinessCategory[] }>;
  branding?: Partial<{ logo_media_id: string | null; favicon_media_id: string | null; primary_color: string; secondary_color: string }>;
  contact?: Partial<StoreContact>;
  social?: Partial<SocialLinks>;
  address?: Partial<BusinessAddress>;
  region?: Partial<{ country: string; currency: string; timezone: string }>;
  seo?: Partial<{ title: string | null; description: string | null; share_image_media_id: string | null; hide_from_search: boolean }>;
  /** Phase 5 */
  checkout?: { cod_enabled?: boolean; /** 5b */ cod_advance?: 'none' | 'delivery_charge' };
  order_prefix?: string;
  notifications?: { new_order_email?: boolean; sms_language?: 'bn' | 'en'; customer_sms?: Partial<Record<CustomerSmsEvent, boolean>> };
  /** 5b (PHASE-5B-CONTRACT §4 settings additions) */
  tax?: { display?: 'none' | 'included'; rate_bps?: number; bin?: string | null };
  invoice?: { footer?: string | null };
}

// ---------- Plans / subscription / features ----------
export type FeatureKey =
  | 'custom_domain' | 'all_couriers' | 'bulk_courier_booking' | 'fake_order_guard' | 'sms_automation'
  | 'custom_roles' | 'multi_warehouse' | 'pos' | 'profit_reports' | 'api_webhooks'
  /** Phase 8.8b (PHASE-8-8B §2.2): suppliers + purchase orders; Starter + Growth. Without it writes 402, reads 200. */
  | 'purchasing'
  /** Phase 8.9d (PHASE-8-9D P89D-40): Facebook & Instagram catalog + Google Merchant Center feeds; Starter + Growth. */
  | 'product_feeds'
  /** Phase 8.9d (PHASE-8-9D P89D-40): Google Tag Manager server-container forwarding; Growth. */
  | 'server_side_tagging';
export type LimitKey = 'orders_per_month' | 'staff_seats' | 'products' | 'courier_connections' | 'sms_per_month'
  /** Phase 6 (PHASE-6-CONTRACT P6-7): custom store_domains rows, any status */
  | 'custom_domains'
  /**
   * Phase 8.5 (PHASE-8-5 P85-13): campaign SMS **parts** / campaign emails per calendar month (store tz). Free 0.
   * Phase 8.6 (P86-8): shared with automation messages; labels "Marketing SMS" / "Marketing emails".
   */
  | 'campaign_sms_per_month' | 'campaign_emails_per_month'
  /** Phase 8.9d (PHASE-8-9D P89D-33): AI credits per calendar month (store tz), shared by the description writer and photos. Free 20 · Starter 300 · Growth 1,500. */
  | 'ai_credits_per_month';
export type SubscriptionStatus = 'trialing' | 'active' | 'past_due' | 'cancelled' | 'expired';

// ---------- Audit ----------
export interface AuditLog {
  id: string; action: string;
  /** Phase 8.1: `platform_user` = Storeplix staff, shown as "Store Plix support" (id null for merchants). */
  actor: { type: AuditActorType; id: string | null; name: string | null } | null;
  subject: { type: string; id: string } | null;
  meta: Record<string, unknown>;
  ip: string | null; user_agent: string | null; created_at: string;
}
export interface AuditLogFilters {
  action?: string; actor_id?: string; subject_id?: string;
  /** Phase 8.1: `platform_user` lists Store Plix support actions only. */
  actor_type?: AuditActorType;
  /** server allowlist; Phase 5 adds 'order' | 'coupon' | 'shipping' | 'store'; 5b 'payment_gateway' | 'courier' | 'shipment' | 'return' */
  subject_type?: string;
  created_from?: string; created_to?: string; page?: number; per_page?: number;
}  // api-client maps these to filter[...] query params

// ---------- Phone OTP (Addendum A) ----------
export type OtpPurpose = 'verify_phone' | 'login' | 'reset_password';
export interface SendOtpInput { phone: string; purpose: OtpPurpose }
/** `dev_otp` is only present in local dev with SMS_DRIVER=log. Never rely on it. */
export interface SendOtpResponse { expires_in: number; resend_in: number; dev_otp?: string }
export interface VerifyPhoneInput { code: string }
export interface OtpLoginInput { phone: string; code: string }
export interface OtpResetPasswordInput { phone: string; code: string; password: string; password_confirmation: string }

// ---------- Theme engine (Phase 3) ----------
export interface ThemeBlock { id: string; type: string; settings: Record<string, unknown> }
export interface ThemeSection {
  id: string; type: string; enabled: boolean;
  settings?: Record<string, unknown>;
  blocks?: ThemeBlock[];
}
export interface ThemeGlobalSettings {
  primaryColor: string; secondaryColor: string; textColor: string; backgroundColor: string;
  fontFamily: string; headingFontFamily: string;
  cornerStyle: 'square' | 'rounded' | 'pill'; buttonStyle: 'solid' | 'outline'; stylePreset: string | null;
  logoOnDarkMediaId: string | null;
  announcement: { enabled: boolean; text: string; href: string | null };
  header: { sticky: boolean; showSearch: boolean; promoLink: { label: string; href: string } | null };
  footer: { tagline: string | null; showPaymentMethods: boolean; paymentMethods: PaymentMethodBadge[] };
  [k: string]: unknown;                     // theme-specific extras (validated by the theme's JSON Schema)
}
export type PaymentMethodBadge = 'cod' | 'bkash' | 'nagad' | 'rocket' | 'upay' | 'visa' | 'mastercard' | 'amex';
export interface ThemeConfig { theme: string; version: string; settings: ThemeGlobalSettings; sections: ThemeSection[] }

export type ThemeAvailability = 'available' | 'coming_soon';
export interface ThemeCatalogEntry {
  code: string; name: string; description: string; version: string;
  status: ThemeAvailability; tier: 'free' | 'premium';
  price_amount: number | null;              // BDT minor units, premium only (display; not purchasable in Phase 3)
  currency: string | null; tags: string[]; is_new: boolean;
}
export interface UserRef { id: string; name: string }
export interface StoreThemeSummary {
  id: string; code: string; name: string; version: string; is_active: boolean;
  draft_revision: number; published_revision: number | null; has_unpublished_changes: boolean;
  draft_updated_at: string; draft_updated_by: UserRef | null;
  published_at: string | null; published_by: UserRef | null; applied_at: string | null;
}
export interface StoreTheme extends StoreThemeSummary {
  draft_config: ThemeConfig;
  published_config: ThemeConfig | null;
  /** Media referenced by draft or published config, for editor thumbnails. */
  media: Record<string, MediaRef>;
}
export interface SaveThemeDraftInput { config: ThemeConfig; base_revision: number }
export interface PublishThemeInput { draft_revision: number }

// ---------- Rich text (strict subset of ProseMirror/Tiptap JSON) ----------
export type RichTextMark =
  | { type: 'bold' | 'italic' | 'underline' | 'strike' }
  | { type: 'link'; attrs: { href: string } };
export interface RichTextText { type: 'text'; text: string; marks?: RichTextMark[] }
export interface RichTextHardBreak { type: 'hardBreak' }
export type RichTextInline = RichTextText | RichTextHardBreak;
export interface RichTextParagraph { type: 'paragraph'; content?: RichTextInline[] }
export interface RichTextHeading { type: 'heading'; attrs: { level: 2 | 3 }; content?: RichTextInline[] }
export interface RichTextListItem { type: 'listItem'; content: RichTextParagraph[] }
export interface RichTextList { type: 'bulletList' | 'orderedList'; content: RichTextListItem[] }
export interface RichTextBlockquote { type: 'blockquote'; content: RichTextParagraph[] }
export type RichTextBlock = RichTextParagraph | RichTextHeading | RichTextList | RichTextBlockquote;
export interface RichTextDoc { type: 'doc'; content: RichTextBlock[] }

// ---------- Pages ----------
export type PageStatus = 'draft' | 'published' | 'hidden';
export type PageTemplateCode =
  | 'blank' | 'about' | 'contact' | 'faq' | 'size_guide' | 'how_to_order' | 'wholesale' | 'privacy' | 'terms' | 'returns';
export type PageBlock =
  | { id: string; type: 'heading'; text: string; level: 2 | 3 }
  | { id: string; type: 'rich_text'; doc: RichTextDoc }
  | { id: string; type: 'image'; media_id: string | null; alt: string | null; caption: string | null }
  | { id: string; type: 'button'; label: string; href: string; style: 'primary' | 'secondary' }
  | { id: string; type: 'callout'; title: string | null; items: string[]; tone: 'info' | 'success' | 'warning' }
  | { id: string; type: 'table'; headers: string[]; rows: string[][] };
export interface PageTemplate {
  code: PageTemplateCode; name: string; description: string;
  category: 'blank' | 'help_policies' | 'about' | 'selling';
  default_title: string; default_slug: string | null; highlights: string[];
}
export interface StorePageSummary {
  id: string; title: string; slug: string; url_path: string;   // "/pages/{slug}"
  status: PageStatus; template: PageTemplateCode;
  in_menus: NavigationHandle[]; revision: number;
  published_at: string | null; updated_at: string; updated_by: UserRef | null;
}
export interface StorePage extends StorePageSummary {
  body: PageBlock[];
  seo: { title: string | null; description: string | null; share_image: MediaRef | null };
  media: Record<string, MediaRef>;          // images referenced by body
}
export interface PageListMeta { counts: Record<'all' | PageStatus, number>; limit: number }
export interface CreatePageInput {
  title?: string; slug?: string; template?: PageTemplateCode; status?: PageStatus; body?: PageBlock[];
  seo?: { title?: string | null; description?: string | null; share_image_media_id?: string | null };
  add_to_menu?: NavigationHandle | null;
}  // title required unless template given
export interface UpdatePageInput {
  revision: number; title?: string; slug?: string; status?: PageStatus; body?: PageBlock[];
  seo?: { title?: string | null; description?: string | null; share_image_media_id?: string | null };
}

// ---------- Navigation ----------
export type NavigationHandle = 'main' | 'footer' | 'help';
export type NavLink =
  | { type: 'home' }
  | { type: 'page'; page_id: string }
  | { type: 'url'; url: string }
  | { type: 'collection'; handle: string }
  | { type: 'builtin'; target: 'track_order' | 'cart' | 'search' };
export interface NavItem { id: string; label: string; link: NavLink; children?: NavItem[] }
export type NavLinkStatus = 'ok' | 'page_unpublished' | 'page_missing';
export interface NavItemResolved extends Omit<NavItem, 'children'> {
  href: string | null; link_status: NavLinkStatus; page_title?: string | null; children?: NavItemResolved[];
}
export interface NavigationMenu {
  id: string; handle: NavigationHandle; title: string; items: NavItemResolved[];
  revision: number; updated_at: string;
}
export interface SaveNavigationInput { title?: string; items: NavItem[]; revision: number }

// ---------- Store SEO (StoreSettings / UpdateStoreSettingsInput additions) ----------
export interface StoreSeo { title: string | null; description: string | null; share_image: MediaRef | null; hide_from_search: boolean }

// ---------- Media list ----------
export interface MediaListFilters { purpose?: MediaPurpose[]; page?: number; per_page?: number }

// ---------- Storefront payload additions ----------
export interface StorefrontMedia {
  id: string; url: string; width: number; height: number; alt: string | null;
  srcset: { url: string; width: number }[];
}
export interface StorefrontNavItem { id: string; label: string; href: string; children: StorefrontNavItem[] }
export interface StorefrontNavMenu { title: string; items: StorefrontNavItem[] }
export interface StorefrontPage {
  id: string; slug: string; title: string; status: PageStatus; body: PageBlock[];
  media: Record<string, StorefrontMedia>;
  seo: { title: string | null; description: string | null; og_image_url: string | null };
  updated_at: string;
}
export interface StorefrontPageIndexEntry { slug: string; updated_at: string }

// ---------- Editor ↔ preview postMessage protocol ----------
export type EditorToPreviewMessage =
  | { source: 'storeplix-editor'; v: 1; type: 'refresh' }
  | { source: 'storeplix-editor'; v: 1; type: 'select'; section_id: string | null }
  | { source: 'storeplix-editor'; v: 1; type: 'scroll-to'; section_id: string };
export type PreviewToEditorMessage =
  | { source: 'storeplix-preview'; v: 1; type: 'ready'; path: string }
  | { source: 'storeplix-preview'; v: 1; type: 'section-click'; section_id: string }
  | { source: 'storeplix-preview'; v: 1; type: 'navigated'; path: string };

// ===================== Phase 4 (PHASE-4-CONTRACT §6) =====================
// ---------- Auth (Phase 4.7) ----------
/** Response of register / login / login/otp / invitation accept / password change after 4.7. */
export interface AuthSession { user: User; /** absolute session expiry, ISO-8601 */ expires_at: string }
export interface MeMeta {
  session_expires_at: string | null;
  /** Phase 8.1: set only in a read-only impersonation session (PHASE-8-1 P8-10). */
  impersonation?: MeImpersonation | null;
}

// ---------- Roles & permissions (Phase 8.3, PHASE-8-3 §2, §8) ----------
export type PermissionKey =
  | 'orders.view' | 'orders.process' | 'orders.refund' | 'fraud.manage' | 'shipments.manage' | 'shipments.cancel'
  | 'products.edit' | 'products.delete' | 'inventory.adjust' | 'purchasing.manage' | 'customers.view' | 'customers.edit'
  | 'customers.delete' | 'costs.view' | 'reports.view' | 'expenses.manage' | 'data.export' | 'data.import' | 'marketing.manage' | 'settings.manage'
  | 'integrations.manage' | 'domains.manage' | 'developers.manage' | 'staff.manage' | 'audit.view' | 'billing.view'
  | 'billing.manage'
  /** Phase 8.8d (PHASE-8-8D §2.1) */
  | 'pos.sell'
  /** Phase 8.8e (PHASE-8-8E §2, P88E-3) */
  | 'inbox.manage'
  /** Phase 8.9c (PHASE-8-9C §2.1, P89C-13) */
  | 'support.manage';
export type PermissionGroupKey = 'orders' | 'shipping' | 'products' | 'customers' | 'money' | 'store' | 'team';

/**
 * §2.1 order (UI order); `billing.manage` last (owner only, never grantable). Phase 8.4 (PHASE-8-4 §2.1):
 * `developers.manage` (group `store`, sensitive) after `domains.manage`; owner + admin, never staff.
 * Phase 8.7 (PHASE-8-7 §2.1): `expenses.manage` (group `money`, sensitive) after `reports.view`; owner + admin, never staff.
 * Phase 8.8a (PHASE-8-8 §2.1): `fraud.manage` (group `orders`, sensitive, requires `orders.view`) after `orders.refund`;
 * owner + admin, never staff.
 * Phase 8.8b (PHASE-8-8B §2.1): `purchasing.manage` (group `products`, sensitive, requires `costs.view`) after
 * `inventory.adjust`; owner + admin, never staff.
 * Phase 8.8d (PHASE-8-8D §2.1, P88D-18): `pos.sell` (group `orders`, not sensitive, requires nothing) after
 * `orders.refund`; owner + admin + staff.
 * Phase 8.8e (PHASE-8-8E §2, P88E-3): `inbox.manage` (group `customers`, not sensitive, requires nothing) after
 * `customers.delete`; owner + admin + staff.
 * Phase 8.9c (PHASE-8-9C §2.1, P89C-13): `support.manage` (group `store`, not sensitive, requires nothing) after
 * `developers.manage`; owner + admin, never staff. 29 grantable keys + owner-only `billing.manage`.
 */
export const PERMISSION_KEYS: readonly PermissionKey[] = [
  'orders.view', 'orders.process', 'orders.refund', 'pos.sell', 'fraud.manage', 'shipments.manage', 'shipments.cancel',
  'products.edit', 'products.delete', 'inventory.adjust', 'purchasing.manage', 'customers.view', 'customers.edit', 'customers.delete',
  'inbox.manage', 'costs.view', 'reports.view', 'expenses.manage', 'data.export', 'data.import', 'marketing.manage', 'settings.manage',
  'integrations.manage', 'domains.manage', 'developers.manage', 'support.manage', 'staff.manage', 'audit.view', 'billing.view', 'billing.manage',
];

/** §2.2 — mirrors App\Domain\Tenancy\Authorization\SystemRole. */
export const SYSTEM_ROLE_PERMISSIONS: Record<SystemRoleKey, readonly PermissionKey[]> = {
  owner: PERMISSION_KEYS,
  admin: PERMISSION_KEYS.filter((k) => k !== 'billing.manage'),
  staff: [
    'orders.view', 'orders.process', 'pos.sell', 'shipments.manage', 'shipments.cancel', 'products.edit',
    'inventory.adjust', 'customers.view', 'customers.edit', 'inbox.manage', 'reports.view',
  ],
};

export interface PermissionDefinition {
  key: PermissionKey; label: string; description: string | null;
  requires: PermissionKey[]; sensitive: boolean; grantable: boolean;
}
export interface PermissionGroup { key: PermissionGroupKey; label: string; permissions: PermissionDefinition[] }
export interface RoleMemberPreview { id: string; name: string }
export interface Role {
  id: string; key: SystemRoleKey | null; name: string; description: string | null; is_system: boolean;
  permissions: PermissionKey[]; members_count: number; invitations_count: number; members_preview: RoleMemberPreview[];
  editable: boolean; revision: number; created_at: string; updated_at: string;
  updated_by: { id: string; name: string } | null;
}
export interface RoleMember {
  id: string; kind: 'member' | 'invitation'; user_id: string | null; name: string | null; email: string;
  phone: string | null; status: 'active' | 'invited' | 'expired'; is_you: boolean;
}
export interface RoleDetail extends Role { members: RoleMember[] }
export interface RolesMeta { custom_roles_used: number; custom_roles_limit: number; custom_roles_enabled: boolean }
export interface CreateRoleInput { name: string; description?: string | null; permissions: PermissionKey[] }
export interface UpdateRoleInput { revision: number; name?: string; description?: string | null; permissions?: PermissionKey[] }

// ---------- Catalog (Phase 4) ----------
export const DEFAULT_LOW_STOCK_THRESHOLD = 5;
export const CATALOG_LIMITS = {
  options: 3, option_values: 20, variants: 100, images: 10, categories_per_product: 10,
  tags: 20, category_depth: 3, categories_per_store: 500, bulk_ids: 100, adjustment_items: 100,
  max_amount: 1_000_000_000,
} as const;

export type ProductStatus = 'draft' | 'active' | 'archived';
export type ProductType = 'simple' | 'variable';
export interface ProductOption { name: string; values: string[] }
export interface CategoryRef { id: string; name: string; slug: string }

export interface Category {
  id: string; parent_id: string | null; name: string; slug: string; description: string | null;
  image: MediaRef | null; depth: 1 | 2 | 3; position: number; is_visible: boolean;
  url_path: string;                 // "/c/{slug}"
  product_count: number; children_count: number;
  created_at: string; updated_at: string;
}
export interface CreateCategoryInput {
  name: string; slug?: string; parent_id?: string | null; description?: string | null;
  image_media_id?: string | null; is_visible?: boolean;
}
export type UpdateCategoryInput = Partial<CreateCategoryInput>;
export interface ReorderCategoriesInput { items: { id: string; parent_id: string | null }[] }

export type StockStatus = 'in_stock' | 'low_stock' | 'out_of_stock' | 'untracked';
/**
 * Product editor / presenter `inventory` block. Since Phase 8.8c (P88C-6, §5.3) every number here is the **online
 * location's** stock row (= the default location); a missing row reads as 0.
 */
export interface InventoryLevel {
  on_hand: number; committed: number; available: number;
  low_stock_threshold: number | null; effective_threshold: number; status: StockStatus;
  /** Phase 8.8c: the online (default) location these numbers belong to. */
  location_id: string;
  /** Phase 8.8c: Σ on_hand over the variant's rows at non-archived locations. */
  total_on_hand: number;
  /** Phase 8.8c: `total_on_hand − on_hand` ("+ n at other locations" in the product editor). */
  other_locations_on_hand: number;
}
export interface ProductVariant {
  id: string; title: string; option_values: string[];      // ordered like Product.options
  sku: string | null; barcode: string | null;
  price_amount: number; compare_at_amount: number | null;
  cost_amount: number | null;                              // null for staff (ViewCosts)
  weight_grams: number | null; position: number; is_default: boolean; is_enabled: boolean;
  track_inventory: boolean; allow_backorder: boolean; image_media_id: string | null;
  inventory: InventoryLevel; updated_at: string;
}
export interface ProductImage { media_id: string; alt: string | null; position: number; media: MediaRef }
export interface ProductStockSummary { on_hand: number; available: number; low_variants: number; out_variants: number; tracked: boolean }
export interface ProductSummary {
  id: string; name: string; slug: string; type: ProductType; status: ProductStatus; currency: string;
  image: MediaRef | null;                                  // cover (first image)
  price_min_amount: number; price_max_amount: number;
  /** Card variant = cheapest enabled variant (first variant when none enabled). */
  price_amount: number; compare_at_amount: number | null; cost_amount: number | null;
  variants_count: number; first_sku: string | null;
  stock: ProductStockSummary; categories: CategoryRef[];
  published_at: string | null; created_at: string; updated_at: string;
}
export interface Product extends ProductSummary {
  description: RichTextDoc | null; tags: string[]; options: ProductOption[];
  variants: ProductVariant[]; images: ProductImage[];
  seo: { title: string | null; description: string | null };
  url_path: string;                                        // "/products/{slug}" (route ships in Phase 5)
  revision: number; created_by: UserRef | null; updated_by: UserRef | null;
}
export interface ProductVariantInput {
  id?: string; option_values?: string[]; sku?: string | null; barcode?: string | null;
  price_amount: number; compare_at_amount?: number | null; cost_amount?: number | null;
  weight_grams?: number | null; is_enabled?: boolean; track_inventory?: boolean; allow_backorder?: boolean;
  image_media_id?: string | null;
  /** New variants only. */
  initial_on_hand?: number;
  low_stock_threshold?: number | null;
}
export interface ProductImageInput { media_id: string; alt?: string | null }
export interface CreateProductInput {
  name: string; slug?: string; status?: ProductStatus; description?: RichTextDoc | null;
  tags?: string[]; category_ids?: string[]; options?: ProductOption[];
  variants: ProductVariantInput[]; images?: ProductImageInput[];
  seo?: { title?: string | null; description?: string | null };
}
export interface UpdateProductInput extends Partial<Omit<CreateProductInput, 'variants'>> {
  revision: number; variants?: ProductVariantInput[];
}
export type ProductSort = '-created_at' | 'created_at' | 'name' | '-name' | 'price' | '-price' | '-updated_at';
export interface ProductListFilters {
  status?: ProductStatus[]; category_id?: string; stock?: 'in' | 'low' | 'out'; q?: string;
  sort?: ProductSort; page?: number; per_page?: number;
}
export interface ProductListMeta extends PaginationMeta {
  counts: Record<'all' | ProductStatus, number>;
  summary: { active_products: number; active_variants: number; low_stock_variants: number; out_of_stock_variants: number };
  plan: { limit: number | null; used: number };
}
export type ProductBulkAction = 'activate' | 'draft' | 'archive' | 'delete' | 'set_categories' | 'add_categories';
export interface ProductBulkInput { action: ProductBulkAction; ids: string[]; category_ids?: string[] }
export interface ProductBulkResult { action: ProductBulkAction; updated: number }

// ---------- Locations (Phase 8.8c part A, PHASE-8-8C-CONTRACT §3.1, §4; openapi 1.18.0) ----------
export type LocationType = 'warehouse' | 'shop';
export const LOCATION_TYPES: readonly LocationType[] = ['warehouse', 'shop'];
export const LOCATION_TYPE_LABELS: Record<LocationType, string> = { warehouse: 'Warehouse', shop: 'Shop' };
/** P88C-2 bounds (WEB Zod mirrors these). */
export const LOCATION_NAME_MAX = 60;
export const LOCATION_ADDRESS_MAX = 200;
/** At most 10 non-archived locations per store. */
export const LOCATIONS_MAX = 10;
/** `{id, name}` summary used on movements, purchase orders, receipts and inventory rows. */
export interface LocationRef { id: string; name: string }
/**
 * `GET …/locations` item (sorted default first, then `position`, then name). `is_default` = the online location
 * ("Online orders ship from here", P88C-4). Exactly one default per store; a default is never archived.
 */
export interface Location {
  id: string;
  name: string;
  type: LocationType;
  address: string | null;
  is_default: boolean;
  position: number;
  archived_at: string | null;
  /** Optional link to a shipping pickup address (display + prefill only). */
  pickup_location: LocationRef | null;
  /** Σ on_hand at this location */
  units_on_hand: number;
  /** Σ on_hand × variant cost; null without `costs.view` */
  stock_value_amount: number | null;
  /** stock rows here with on_hand > 0 */
  variants_count: number;
  created_at: string;
  updated_at: string;
}
/** POST …/locations (201; plan `multi_warehouse` for the 2nd+ active location) and PATCH (partial). `settings.manage`. */
export interface LocationInput {
  name: string;
  type: LocationType;
  address?: string | null;
  pickup_location_id?: string | null;
}
export type UpdateLocationInput = Partial<LocationInput>;
/**
 * `GET …/locations` filter. `archived` omitted = every location (active and archived, so the Warehouses tab can offer
 * Unarchive); `false` = active only; `true` = archived only. Not paginated (≤ 10 active).
 */
export interface LocationListFilters { archived?: boolean }
/**
 * P88C-17 reasons in `error.details.reasons` of 409 `location_in_use` (archive). Part B: `open_transfers` = a draft or
 * in-transit transfer from or to it; `open_counts` = an in-progress count there.
 */
export type LocationInUseReason =
  | 'is_default' | 'has_stock' | 'has_committed' | 'open_purchase_orders' | 'open_transfers' | 'open_counts';
export const LOCATION_IN_USE_REASONS: readonly LocationInUseReason[] = [
  'is_default', 'has_stock', 'has_committed', 'open_purchase_orders', 'open_transfers', 'open_counts',
];
/** §9 error codes added by 8.8c part A (`insufficient_stock`, `feature_not_in_plan` already exist). */
export type LocationErrorCode = 'location_in_use' | 'location_name_taken' | 'location_locked' | 'location_archived';
/** P88C-18 audit actions (part A). */
export type LocationAuditAction =
  | 'location.created' | 'location.updated' | 'location.archived' | 'location.unarchived' | 'location.made_default';
export const LOCATION_AUDIT_ACTIONS: readonly LocationAuditAction[] = [
  'location.created', 'location.updated', 'location.archived', 'location.unarchived', 'location.made_default',
];

// ---------- Inventory ----------
/** Phase 8.8c: one location's numbers for a variant in `InventoryItem.locations`. */
export interface InventoryItemLocation { id: string; name: string; on_hand: number; committed: number; available: number }
/**
 * Phase 8.8c (§5.4): without `filter[location_id]` ("All locations") the top-level numbers are **totals** over
 * non-archived locations and `location_id` is null; with a filter they are that location's row only. Also the
 * external API item (`GET /external/…/inventory`), where without a filter top-level `on_hand`/`available` keep meaning
 * the **online location** (documented in openapi) and `locations[]` carries the per-location numbers.
 */
export interface InventoryItem {
  variant_id: string;
  product: { id: string; name: string; status: ProductStatus; image: MediaRef | null };
  title: string; option_values: string[]; sku: string | null; barcode: string | null;
  on_hand: number; committed: number; available: number;
  low_stock_threshold: number | null; effective_threshold: number; status: StockStatus;
  track_inventory: boolean; price_amount: number; cost_amount: number | null; updated_at: string;
  /**
   * Phase 8.8b (PHASE-8-8B §8.1, §10.1): units still expected on open purchase orders (`ordered` / `partially_received`;
   * Σ ordered − received − damaged). Always an integer (0 when none); visible to every inventory reader.
   */
  incoming: number;
  /** Phase 8.8c: the filtered location, null for "All locations". */
  location_id: string | null;
  /** Phase 8.8c: one entry per non-archived location (missing rows read as 0), default first then position. */
  locations: InventoryItemLocation[];
}
export interface InventorySummary {
  currency: string; stock_value_cost_amount: number | null; stock_value_price_amount: number;
  units_on_hand: number; committed_units: number; low_stock_variants: number; out_of_stock_variants: number;
  variants_count: number; products_count: number;
}
export interface InventoryListMeta extends PaginationMeta { summary: InventorySummary }
export interface InventoryListFilters {
  q?: string; stock?: ('in' | 'low' | 'out' | 'untracked')[];
  category_id?: string; product_id?: string;
  /** Phase 8.8c `filter[location_id]`; omitted = All locations (totals). */
  location_id?: string;
  sort?: 'name' | 'available' | '-available' | '-updated_at'; page?: number; per_page?: number;
}
/**
 * Phase 8.8c adds `transfer_out`, `transfer_in` (stock transfers, part B) and `count` (stock counts, part B).
 * Phase 8.8d adds `pos_sale` (a till sale at the register location, reference `order`; PHASE-8-8D P88D-6).
 */
export type StockMovementReason =
  | 'initial' | 'received' | 'correction' | 'damaged' | 'lost' | 'returned' | 'import' | 'other' | 'order_shipped'
  | 'order_returned' | 'transfer_out' | 'transfer_in' | 'count' | 'pos_sale';
export type ManualStockReason = Exclude<
  StockMovementReason, 'initial' | 'import' | 'order_shipped' | 'order_returned' | 'transfer_out' | 'transfer_in' | 'count' | 'pos_sale'
>;
export interface StockAdjustmentItem {
  variant_id: string; mode: 'delta' | 'set'; quantity: number; expected_on_hand?: number;
  /** Phase 8.8c (P88C-7): omitted = the default location. `expected_on_hand` / `set` apply to that location's row. */
  location_id?: string;
}
/** PATCH …/inventory/{variant} (threshold). Phase 8.8c: `location_id` omitted = the default location's row. */
export interface InventoryThresholdInput { low_stock_threshold: number | null; location_id?: string }
export interface StockAdjustmentInput { reason: ManualStockReason; note?: string | null; items: StockAdjustmentItem[] }
export interface StockMovement {
  id: string; variant_id: string; product: { id: string; name: string };
  variant_title: string; sku: string | null; delta: number; on_hand_after: number;
  reason: StockMovementReason; note: string | null;
  /**
   * `return` since 5b; `purchase_order` since 8.8b (reason `received`; `note` = "PO-0012 · {supplier name}", PHASE-8-8B §5.3).
   */
  reference: { type: StockMovementReferenceType; id: string } | null;
  /** Phase 8.4: a movement made with an API key renders `{ type: 'api_key', id, name: "API: <key name>" }`. */
  actor: UserRef | { type: 'api_key'; id: string; name: string } | null; created_at: string;
  /** Phase 8.8c: the stock row's location (every ledger row has one). */
  location: LocationRef;
}
/** Phase 8.8c adds `stock_transfer` and `stock_count` (part B). */
export type StockMovementReferenceType = 'import' | 'order' | 'return' | 'purchase_order' | 'stock_transfer' | 'stock_count';
export interface StockAdjustmentResult { items: InventoryItem[]; movements: StockMovement[] }
export interface StockMovementFilters {
  variant_id?: string; product_id?: string; reason?: StockMovementReason[];
  /** Phase 8.8b: `filter[reference_type]` (single value), e.g. `purchase_order`. */
  reference_type?: StockMovementReferenceType;
  /** Phase 8.8c `filter[location_id]`. */
  location_id?: string;
  created_from?: string; created_to?: string; page?: number; per_page?: number;
}  // api-client maps to filter[...] / filter[created_at][gte|lte]

// ---------- Customers ----------
export type CustomerChannel = 'facebook' | 'instagram' | 'whatsapp' | 'website' | 'phone' | 'walk_in' | 'other';
export interface Customer {
  id: string; name: string;
  phone: string | null;                                    // "8801XXXXXXXXX"
  email: string | null; district: string | null; area: string | null;
  channel: CustomerChannel | null; source: 'manual' | 'import' | 'storefront';
  tags: string[]; accepts_marketing: boolean;
  orders_count: number; total_spent_amount: number; currency: string; last_order_at: string | null;
  delivered_orders_count: number; returned_orders_count: number;
  notes_count: number; revision: number; created_at: string; updated_at: string; created_by: UserRef | null;
  /** Phase 8.5 (PHASE-8-5 §4.1): computed per-channel marketing status (suppressions + eligibility P85-3). */
  marketing: CustomerMarketing;
  /** Phase 8.8a (PHASE-8-8 §6.5): own-shop risk tier (P88-4); replaces the 8.5 risk class. Shown with `customers.view`. */
  risk: CustomerRisk;
}
export interface CustomerNote { id: string; body: string; author: UserRef | null; created_at: string; can_delete: boolean }
export interface CustomerDetail extends Customer { notes: CustomerNote[] }
export interface CreateCustomerInput {
  name: string; phone?: string | null; email?: string | null; district?: string | null; area?: string | null;
  channel?: CustomerChannel | null; tags?: string[]; accepts_marketing?: boolean;
}
export interface UpdateCustomerInput extends Partial<CreateCustomerInput> { revision: number }
export interface CustomerListFilters {
  q?: string; channel?: CustomerChannel[]; tag?: string; created_from?: string;
  /** Phase 8.8a (PHASE-8-8 §10.3): `filter[risk]=good,careful,risky,new` */
  risk?: RiskTier[];
  sort?: '-created_at' | 'name' | '-total_spent' | '-last_order_at'; page?: number; per_page?: number;
}
export interface CustomerListMeta extends PaginationMeta { counts: { all: number; new_this_month: number } }

// ---------- Imports / exports ----------
/** Phase 8.8b (P88B-15): `suppliers` is import-only (no export); needs `data.import` + `purchasing.manage`. */
export type DataImportType = 'products' | 'customers' | 'suppliers';
export type DataImportStatus = 'uploaded' | 'validating' | 'validated' | 'importing' | 'completed' | 'failed' | 'cancelled';
export type ProductImportField =
  | 'handle' | 'name' | 'description' | 'status' | 'category' | 'tags'
  | 'option1_name' | 'option1_value' | 'option2_name' | 'option2_value' | 'option3_name' | 'option3_value'
  | 'sku' | 'barcode' | 'price' | 'compare_at_price' | 'cost_price' | 'stock' | 'location' | 'weight_kg'
  | 'seo_title' | 'seo_description' | 'image_urls';
export type CustomerImportField = 'name' | 'phone' | 'email' | 'district' | 'area' | 'channel' | 'tags' | 'accepts_marketing' | 'note';
/** Phase 8.8b (P88B-15): match by phone, else by exact name (case-insensitive) among this store's suppliers. */
export type SupplierImportField =
  | 'name' | 'contact_name' | 'phone' | 'city' | 'supplies' | 'payment_terms_days' | 'lead_time_days'
  | 'pays_by_method' | 'pays_by_account' | 'notes';
export type ImportField = ProductImportField | CustomerImportField | SupplierImportField;
export interface ImportOptions { update_existing: boolean; import_as_draft: boolean; create_missing_categories: boolean }
export interface ImportSummary {
  total: number; create: number; update: number; unchanged: number;
  warnings: number; errors: number; over_limit: number;
}
export interface DataImport {
  id: string; type: DataImportType; status: DataImportStatus;
  filename: string; size_bytes: number; row_count: number | null;
  headers: string[]; samples: Record<string, string | null>;
  suggested_map: Record<string, ImportField | null>;
  column_map: Record<string, ImportField | null> | null;
  options: ImportOptions; summary: ImportSummary | null;
  progress: { processed: number; total: number };
  failure_reason: string | null; created_by: UserRef | null;
  created_at: string; validated_at: string | null; completed_at: string | null;
}
export interface ValidateImportInput { column_map: Record<string, ImportField | null>; options: ImportOptions }
export interface RunImportInput { allow_partial?: boolean }
export interface ImportRowMessage { level: 'warning' | 'error'; field: ImportField | null; message: string }
export interface DataImportRow {
  row_number: number; status: 'ready' | 'warning' | 'error';
  action: 'create' | 'update' | 'unchanged' | 'skip';
  label: string; key: string | null;
  preview: { price_amount: number | null; stock: number | null; variants: number | null };
  messages: ImportRowMessage[]; result_id: string | null;
}
export type DataExportStatus = 'queued' | 'running' | 'completed' | 'failed' | 'expired';
export interface DataExport {
  id: string; type: DataImportType; status: DataExportStatus; row_count: number | null;
  filename: string | null; download_url: string | null; expires_at: string | null;
  created_by: UserRef | null; created_at: string;
}
export type CreateExportInput =
  | { type: 'products'; filters?: Omit<ProductListFilters, 'page' | 'per_page' | 'sort'> & { ids?: string[] } }
  | { type: 'customers'; filters?: Omit<CustomerListFilters, 'page' | 'per_page' | 'sort'> };

// ---------- Dashboard ----------
export interface DashboardSummary {
  currency: string; timezone: string; generated_at: string;
  products: { total: number; active: number; draft: number; archived: number; limit: number | null };
  inventory: { low_stock_variants: number; out_of_stock_variants: number; units_on_hand: number; stock_value_cost_amount: number | null };
  customers: { total: number; new_this_month: number };
  /** null means "no order data yet" → empty states. */
  orders: OrderDashboard | null;
  setup: { has_products: boolean };
}

// ---------- Storefront product feed ----------
export interface StorefrontProductCard {
  id: string; slug: string; name: string;
  subtitle: string | null;                                 // first category name
  price_amount: number; compare_at_amount: number | null; currency: string;
  on_sale: boolean; image: StorefrontMedia | null;
}

// ==================== Phase 5a: Commerce (PHASE-5-CONTRACT §6) ====================
// ---------- Geo ----------
export interface BdDivision { code: string; name: string; name_bn: string }
export interface BdDistrict { code: string; division_code: string; name: string; name_bn: string }
export interface BdThana { code: string; district_code: string; name: string; name_bn: string; is_city: boolean }
export interface BdGeo { version: string; divisions: BdDivision[]; districts: BdDistrict[]; thanas: BdThana[] }

export type AddressLabel = 'home' | 'office';
export interface AddressInput {
  district_code: string; thana_code: string; area?: string | null;
  address_line: string; landmark?: string | null; label?: AddressLabel | null;
}
export interface Address extends Required<Omit<AddressInput, 'label'>> {
  division_code: string; division: string; district: string; thana: string; label: AddressLabel | null;
}

// ---------- Permissions (P5-21) ----------

// ---------- Shipping ----------
export interface ShippingZoneArea { district_code: string; thana_code: string | null; label: string }
export interface ShippingZone {
  id: string; name: string; kind: 'custom' | 'fallback'; charge_amount: number;
  min_days: number; max_days: number; is_active: boolean; position: number;
  areas: ShippingZoneArea[]; area_summary: string;        // "Dhaka city · 41 thanas"
}
export interface ShippingZoneInput {
  id?: string; name: string; kind: 'custom' | 'fallback'; charge_amount: number;
  min_days: number; max_days: number; is_active?: boolean;
  areas?: { district_code: string; thana_code?: string | null }[];
}
export interface PickupLocation {
  id: string; name: string; contact_name: string | null; contact_phone: string | null;
  district_code: string; thana_code: string; district: string; thana: string;
  address_line: string; is_default: boolean; created_at: string; updated_at: string;
}
export interface PickupLocationInput {
  name: string; contact_name?: string | null; contact_phone?: string | null;
  district_code: string; thana_code: string; address_line: string; is_default?: boolean;
}
export interface ShippingSettings {
  zones: ShippingZone[]; pickup_locations: PickupLocation[];
  free_delivery_over_amount: number | null; configured: boolean;
}
export interface SaveShippingInput { zones: ShippingZoneInput[]; free_delivery_over_amount: number | null }
export interface ShippingQuote {
  zone_id: string; zone_name: string; min_days: number; max_days: number;
  charge_amount: number;          // before free delivery
  amount: number;                 // what the shopper pays
  is_free: boolean;
}

// ---------- Store settings additions ----------
export type CustomerSmsEvent = 'order_placed' | 'order_confirmed' | 'order_shipped' | 'order_cancelled' | 'payment_link' | 'order_updated';
export interface StoreCommerceSettings {
  checkout: { cod_enabled: boolean; /** 5b */ cod_advance: 'none' | 'delivery_charge' };
  order_prefix: string;                      // effective prefix
  next_order_number: string;                 // "GS-1049"
  notifications: {
    new_order_email: boolean; sms_language: 'bn' | 'en';
    customer_sms: Record<CustomerSmsEvent, boolean>;
  };
  /** 5b */
  tax: { display: 'none' | 'included'; rate_bps: number; bin: string | null };
  invoice: { footer: string | null };
}

// ---------- Coupons ----------
export type CouponType = 'percentage' | 'fixed' | 'free_shipping';
export type CouponStatus = 'draft' | 'active' | 'disabled';
export type CouponDisplayStatus = CouponStatus | 'scheduled' | 'expired' | 'used_up';
export type CouponAppliesTo = 'all' | 'categories' | 'products';
export interface Coupon {
  id: string; code: string; type: CouponType;
  percent_bps: number | null; amount: number | null; max_discount_amount: number | null;
  applies_to: CouponAppliesTo; categories: CategoryRef[];
  products: { id: string; name: string; image: MediaRef | null; price_min_amount: number }[];
  min_subtotal_amount: number | null; usage_limit: number | null; usage_per_customer: number | null;
  first_order_only: boolean; starts_at: string; ends_at: string | null;
  status: CouponStatus; display_status: CouponDisplayStatus;
  stats: { used_count: number; orders_count: number; revenue_amount: number; discount_amount: number };
  share_path: string;                        // "/discount/WINTER15"
  revision: number; created_by: UserRef | null; created_at: string; updated_at: string;
}
export interface CreateCouponInput {
  code: string; type: CouponType; percent_bps?: number | null; amount?: number | null;
  max_discount_amount?: number | null; applies_to?: CouponAppliesTo;
  category_ids?: string[]; product_ids?: string[];          // ≤ 100 each
  min_subtotal_amount?: number | null; usage_limit?: number | null; usage_per_customer?: number | null;
  first_order_only?: boolean; starts_at?: string; ends_at?: string | null; status?: CouponStatus;
}
export interface UpdateCouponInput extends Partial<CreateCouponInput> { revision: number }
export interface CouponListFilters {
  q?: string; type?: CouponType[]; status?: CouponDisplayStatus[];
  sort?: '-created_at' | '-revenue' | '-used_count'; page?: number; per_page?: number;
}
export interface CouponListMeta extends PaginationMeta { counts: Record<'all' | 'active' | 'scheduled' | 'expired', number> }

// ---------- Storefront catalog ----------
export interface StorefrontProductQuery {
  sort?: 'latest' | 'bestsellers' | 'price_asc' | 'price_desc'; limit?: number; page?: number; per_page?: number;
  on_sale?: boolean; category?: string; q?: string; price_min?: number; price_max?: number;
  in_stock?: boolean; exclude?: string;
}   // replaces the Phase 4 StorefrontProductQuery (superset)
export interface StorefrontProductListMeta extends Partial<PaginationMeta> { has_products: boolean }
export interface StorefrontVariant {
  id: string; title: string; option_values: string[];
  price_amount: number; compare_at_amount: number | null; image_media_id: string | null;
}
export interface StorefrontProduct {
  id: string; slug: string; name: string; description: RichTextDoc | null;
  options: ProductOption[]; variants: StorefrontVariant[];      // enabled variants only
  images: { media_id: string; alt: string | null; media: StorefrontMedia }[];
  price_min_amount: number; price_max_amount: number; currency: string;
  categories: { slug: string; name: string }[];                 // first = primary for breadcrumb
  seo: { title: string | null; description: string | null };
  url_path: string; is_preview_only: boolean; updated_at: string;
}
export interface StorefrontAvailability {
  variants: { id: string; available: boolean; low_stock: number | null }[];
}
export interface StorefrontCategory {
  slug: string; name: string; image: StorefrontMedia | null; url_path: string;   // "/c/{slug}"
  children: StorefrontCategory[];
}
export interface StorefrontCategoryDetail extends Omit<StorefrontCategory, 'children'> {
  description: string | null; ancestors: { slug: string; name: string }[];
  children: { slug: string; name: string; url_path: string }[];
}
export interface StorefrontCommerce {
  checkout_enabled: boolean; payment_methods: PaymentMethod[];
  free_delivery_over_amount: number | null;
  delivery: { name: string; charge_amount: number; min_days: number; max_days: number }[];
  /** 5b */
  cod_advance: 'none' | 'delivery_charge';
}

// ---------- Cart ----------
export type CartLineIssue = 'unavailable' | 'insufficient_stock';
export interface CartLine {
  id: string; variant_id: string; product_slug: string; product_name: string; variant_title: string;
  option_values: string[]; image: StorefrontMedia | null; quantity: number;
  unit_price_amount: number; compare_at_amount: number | null; line_amount: number;
  issue: CartLineIssue | null; max_quantity: number | null; low_stock: number | null;
}
export interface Cart {
  lines: CartLine[]; lines_count: number; items_count: number; currency: string;
  coupon: { code: string; type: CouponType; discount_amount: number; free_shipping: boolean } | null;
  subtotal_amount: number; discount_amount: number; savings_amount: number; estimated_total_amount: number;
  free_delivery: { threshold_amount: number; remaining_amount: number } | null;
  can_checkout: boolean;
}
export interface CartMeta { cart_token?: string; notices?: string[] }

// ---------- Checkout / storefront orders ----------
/** Phase 8.9d (PHASE-8-9D §9): `nagad` when connected and enabled. */
export type PaymentMethod = 'cod' | 'bkash' | 'sslcommerz' | 'nagad';
/** Phase 8.8d: an order's method also allows `pos` (till sales; the payments list says how it was paid). Checkout never accepts it. */
export type OrderPaymentMethod = PaymentMethod | 'pos';
export interface CheckoutInput {
  contact: { name: string; phone: string; email?: string | null };
  shipping_address: AddressInput; payment_method: PaymentMethod;
  customer_note?: string | null; accepts_marketing?: boolean; expected_total_amount: number;
  /** 5b: COD order with the delivery charge paid in advance */
  advance_gateway?: GatewayProvider | null;
  /**
   * Phase 8.8a (PHASE-8-8 §7, P88-13): 6-digit code from `POST /storefront/checkout/otp` when it answered
   * `required: true`. Missing → 422 `otp_required`; wrong → 422 `otp_invalid` (`details.attempts_left`).
   */
  otp_code?: string | null;
  /**
   * Phase 8.9d (PHASE-8-9D §5.5): first-party click/browser ids and consent read server-side by the storefront from its
   * own cookies, saved for the order's server-side purchase/refund events. Absent = nothing saved.
   */
  tracking?: TrackingCheckoutContext | null;
}
export interface StorefrontOrderLine {
  product_name: string; variant_title: string; quantity: number; image: StorefrontMedia | null;
  unit_price_amount: number; total_amount: number;
}
export interface StorefrontOrder {
  number: string; status: OrderStatus; payment_method: PaymentMethod; placed_at: string;
  customer_name: string; customer_phone: string; shipping_address: Address;
  lines: StorefrontOrderLine[]; coupon_code: string | null;
  subtotal_amount: number; discount_amount: number; shipping_amount: number; total_amount: number;
  due_amount: number; currency: string; delivery: { zone_name: string; min_days: number | null; max_days: number | null };
  /** 5b */
  payment: StorefrontPaymentState | null; paid_amount: number;
}
export interface CheckoutResult { order: StorefrontOrder; confirmation_token: string; /** 5b */ payment: PaymentInitiation | null }
export interface TrackOrderInput { number: string; phone: string }
export interface StorefrontOrderTracking {
  number: string; status: OrderStatus; placed_at: string;
  shipping: { district: string; thana: string };
  lines: StorefrontOrderLine[]; total_amount: number; due_amount: number; currency: string;
  timeline: { status: OrderStatus; at: string }[];
  shipment: {
    carrier_name: string | null; tracking_code: string | null; tracking_url: string | null;
    /** 5b-3 (§11): courier status and times only, never rider data, location or courier text */
    status: ShipmentStatus | null; status_at: string | null; checked_at: string | null;
    events: { status: ShipmentStatus; at: string }[];
  } | null;
  /**
   * Phase 8.8e (PHASE-8-8E §10): order-page Messages; null (or absent on older APIs) when the shop's order-messages
   * channel is off. `access_token` is a store-bound signed token for `X-Order-Access` (server-side only; keep it in an
   * httpOnly cookie).
   */
  messages?: StorefrontOrderMessagesAccess | null;
}

// ---------- Orders (merchant) ----------
export type OrderStatus = 'pending_payment' | 'pending' | 'confirmed' | 'ready_to_ship' | 'shipped' | 'delivered' | 'returned' | 'cancelled';
export type PaymentStatus = 'unpaid' | 'partially_paid' | 'paid' | 'partially_refunded' | 'refunded';
export type OrderChannel = 'website' | 'facebook' | 'instagram' | 'whatsapp' | 'phone' | 'walk_in' | 'landing_page' | 'other';
export type CancelReason = 'customer_request' | 'fake_order' | 'unreachable' | 'out_of_stock' | 'duplicate' | 'other' | 'payment_timeout' | 'payment_link_expired';
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending_payment: ['confirmed', 'pending', 'cancelled'], pending: ['confirmed', 'cancelled'], confirmed: ['ready_to_ship', 'shipped', 'cancelled'],
  ready_to_ship: ['shipped', 'confirmed', 'cancelled'], shipped: ['delivered', 'returned'],
  delivered: [], returned: [], cancelled: [],
};
export interface OrderCustomerSummary {
  id: string | null; name: string; phone: string; email: string | null;
  orders_count: number; delivered_orders_count: number; returned_orders_count: number;
  total_spent_amount: number;
  /** Phase 8.8a (PHASE-8-8 §6.5): own-shop tier of the customer row (or of the phone when `id` is null). */
  risk: CustomerRisk;
}
export interface OrderSummary {
  id: string; number: string; status: OrderStatus; payment_status: PaymentStatus; payment_method: OrderPaymentMethod;
  channel: OrderChannel;
  /** Phase 8.8d: `pos` = a till sale (delivered + paid at once; walk-in sales have an empty phone, district and address). */
  created_via: OrderCreatedVia;
  customer: OrderCustomerSummary; district: string; thana: string;
  items_count: number; total_amount: number; paid_amount: number; due_amount: number; currency: string;
  coupon_code: string | null; tags: string[]; placed_at: string; updated_at: string;
  /** 5b */
  shipment: { provider: Shipment['provider']; status: ShipmentStatus; consignment_id: string | null } | null;
  return_status: OrderReturnStatus;
  /** Phase 8.8a (PHASE-8-8 §6.5): fake-order guard state; null when the order has no check and no hold. */
  guard: OrderGuard | null;
  /** Phase 8.8d (PHASE-8-8D §8): present for `created_via = 'pos'`, else null. */
  pos?: OrderPosRef | null;
}
export type OrderCreatedVia = 'storefront' | 'dashboard' | 'pos';
export const ORDER_CREATED_VIA: readonly OrderCreatedVia[] = ['storefront', 'dashboard', 'pos'];
/** Phase 8.8d: the till sale behind a POS order. */
export interface OrderPosRef { sale_id: string; register_id: string; register_name: string }
export interface OrderItem {
  id: string; product_id: string | null; variant_id: string | null;
  product_name: string; variant_title: string; option_values: string[]; sku: string | null;
  image: MediaRef | null; unit_price_amount: number; compare_at_amount: number | null;
  unit_cost_amount: number | null;                         // null for staff (ViewCosts)
  quantity: number; subtotal_amount: number; discount_amount: number; total_amount: number;
  restocked_quantity: number;
  current_stock: { available: number; tracked: boolean } | null;   // "43 in stock"; null when variant deleted
}
export interface OrderEvent {
  id: string; type: 'placed' | 'status_changed' | 'note' | 'edited' | 'payment' | 'refund' | 'shipment' | 'notification' | 'coupon_released'
    | 'payment_link' | 'items_edited' | 'return' | 'document'
    /** Phase 8.8a: guard decision / release (`meta`: `decision`, `hold`, `tier`, `rate`, `reasons`). */
    | 'guard';
  from_status: OrderStatus | null; to_status: OrderStatus | null;
  /** Phase 8.4: `api_key` = written through the external API (`id` = key id, `name` = "API: <key name>", `user` null). */
  actor: { type: 'user' | 'customer' | 'system'; user: UserRef | null } | { type: 'api_key'; user: null; id: string; name: string };
  body: string | null; meta: Record<string, unknown>; created_at: string;
}
export interface Payment {
  id: string; provider: PaymentProvider; type: 'charge' | 'refund';
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled'; amount: number; currency: string;
  method: RefundMethod | null; reference: string | null; note: string | null;
  actor: UserRef | null; created_at: string;
  /** 5b */
  purpose: PaymentPurpose; provider_trx_id: string | null; refunded_amount: number;
  expires_at: string | null; failure_code: string | null; payment_link_id: string | null;
  return_request_id: string | null; can_refund: boolean;
  /** Phase 8.8d (PHASE-8-8D §6.3): the till session the money went into or out of; null for every other payment. */
  pos_session_id?: string | null;
}
export interface Shipment {
  id: string; provider: 'manual' | CourierProvider; carrier_name: string | null;
  tracking_code: string | null; tracking_url: string | null; status: ShipmentStatus;
  cod_amount: number; shipped_at: string | null; delivered_at: string | null; returned_at: string | null;
  /** 5b */
  consignment_id: string | null; provider_status: string | null; attempts: number; problem: ShipmentProblem | null;
  weight_grams: number | null; delivery_fee_amount: number | null; cod_charge_amount: number | null;
  cod_collected_amount: number | null; last_location: string | null; last_event_at: string | null;
  booked_at: string | null; picked_up_at: string | null; cancelled_at: string | null; failure_reason: string | null;
}
export interface Order extends OrderSummary {
  contact: { name: string; phone: string; email: string | null };
  shipping_address: Address; customer_note: string | null;
  items: OrderItem[]; events: OrderEvent[]; payments: Payment[]; shipment: Shipment | null;
  subtotal_amount: number; discount_amount: number; shipping_amount: number; shipping_discount_amount: number;
  tax_amount: number; refunded_amount: number;
  shipping_zone_name: string; delivery_min_days: number | null; delivery_max_days: number | null; shipping_overridden: boolean;
  cancel_reason: CancelReason | null;
  timestamps: Partial<Record<'confirmed_at' | 'shipped_at' | 'delivered_at' | 'returned_at' | 'cancelled_at', string>>;
  allowed_transitions: OrderStatus[];                      // already filtered by role
  can: { edit: boolean; cancel: boolean; refund: boolean };
  revision: number; created_by: UserRef | null;
  /** 5b */
  shipments: Shipment[]; payment_expires_at: string | null;
  payment_links: PaymentLink[]; invoice_printed_at: string | null; label_printed_at: string | null;
  source_order_id: string | null;
}
export interface OrderListFilters {
  status?: OrderStatus[]; payment_status?: PaymentStatus[]; channel?: OrderChannel[]; district_code?: string;
  customer_id?: string; coupon_id?: string; placed_from?: string; placed_to?: string; q?: string;
  sort?: '-placed_at' | 'placed_at' | '-total'; page?: number; per_page?: number;
  /** 5b */
  printed?: 'invoice' | 'label'; not_printed?: 'invoice' | 'label';
  /** 5b-3: `filter[has_shipment]=0|1` (active courier or manual shipment) */
  has_shipment?: boolean;
  /** Phase 8.8a (PHASE-8-8 §6.5): `filter[risk]` = `guard.tier`, else the customer's tier */
  risk?: RiskTier[];
  /** Phase 8.8a: `filter[guard_hold]=1` → held orders only (`guard.hold` not null) */
  guard_hold?: boolean;
  /** Phase 8.8d: `filter[created_via]` comma list */
  created_via?: OrderCreatedVia[];
}
/** Phase 8.8a: `counts.held` = orders with `guard.hold` not null (any status, ignores the status filter like the rest). */
export interface OrderListMeta extends PaginationMeta { counts: Record<'all' | OrderStatus | 'held', number> }
export interface ManualOrderInput extends Omit<CheckoutInput, 'expected_total_amount' | 'payment_method'> {
  items: { variant_id: string; quantity: number }[]; channel: Exclude<OrderChannel, 'website'>;
  payment_method?: 'cod'; coupon_code?: string | null; shipping_amount_override?: number | null;
  customer_id?: string | null; notify_customer?: boolean;
}
export interface OrderQuote {
  lines: (Omit<OrderItem, 'id' | 'restocked_quantity'> & { issue: CartLineIssue | null })[];
  zone: ShippingQuote | null; coupon_error: string | null;
  subtotal_amount: number; discount_amount: number; shipping_amount: number; total_amount: number;
  customer: OrderCustomerSummary | null;                   // matched by phone in this store
}
export interface UpdateOrderInput {
  revision: number; contact?: { name?: string; phone?: string; email?: string | null };
  shipping_address?: AddressInput; customer_note?: string | null; tags?: string[];
}
export interface ShipOrderInput { carrier_name?: string | null; tracking_code?: string | null; tracking_url?: string | null; notify_customer?: boolean }
export interface ReturnOrderInput { restock: { item_id: string; quantity: number }[]; note?: string | null }
export interface CancelOrderInput { reason: CancelReason; note?: string | null; notify_customer?: boolean; /** 5b */ refund_to_gateway?: boolean }
/** Also the method of manual charge rows. `card` since Phase 8.8d (a till payment on an external card terminal). */
export type RefundMethod = 'cash' | 'bkash_personal' | 'nagad_personal' | 'bank' | 'other' | 'gateway' | 'card';
export interface RefundInput { amount: number; method: RefundMethod; reference?: string | null; note?: string | null; /** 5b */ payment_id?: string | null; return_id?: string | null }
export interface OrderBulkInput { action: 'confirm' | 'ready'; ids: string[] }
export interface OrderBulkResult { action: 'confirm' | 'ready'; updated: number; skipped: { id: string; reason: string }[] }

// ---------- Go-live ----------
export type LaunchItemKey = 'products' | 'shipping' | 'payments' | 'contact_phone' | 'policy_pages' | 'first_order';
export interface LaunchChecklist {
  status: 'draft' | 'active'; can_publish: boolean; published_at: string | null; shop_url: string;
  items: { key: LaunchItemKey; required: boolean; done: boolean; href: string }[];
}

// ---------- Dashboard ----------
export interface OrderDashboard {
  this_month: {
    count: number; sales_amount: number; delivered_count: number; returned_count: number;
    cancelled_count: number; delivery_success_rate: number | null;   // 0..1
  };
  waiting: { pending: number; confirmed: number; ready_to_ship: number; /** 5b-2: orders awaiting online payment */ pending_payment: number;
    /** 5b-3: confirmed / ready_to_ship orders with no active courier shipment */ to_book: number };
  /** 5b-3: active shipments the courier flagged */
  shipments: { problems: number };
  best_sellers: { product_id: string; name: string; image: MediaRef | null; units: number }[];
  plan: { used: number; limit: number | null };
}

// ==================== Phase 5b: online money, couriers, documents, order changes (PHASE-5B-CONTRACT §9) ====================
// Note: `ReturnType` below shadows TypeScript's global ReturnType<T> inside this module only; this file never uses the global.
// ---------- Integrations (shared) ----------
/** Phase 8.9d (PHASE-8-9D §9): `nagad` is the third gateway behind the same interface. */
export type GatewayProvider = 'bkash' | 'sslcommerz' | 'nagad';
export type CourierProvider = 'steadfast' | 'pathao' | 'redx';
export type IntegrationMode = 'sandbox' | 'live';
export type IntegrationStatus = 'not_connected' | 'connected' | 'error' | 'disconnected';

// ---------- Payment gateways ----------
export interface PaymentGatewayAccount {
  provider: GatewayProvider; status: IntegrationStatus; mode: IntegrationMode | null;
  credentials_hint: string | null;            // "••••3f9a"; never the secret
  enabled: boolean; is_default: boolean;
  verified_at: string | null; last_checked_at: string | null; last_error_code: string | null;
  connected_by: UserRef | null; connected_at: string | null; revision: number;
  /**
   * Phase 8.9d (PHASE-8-9D P89D-45): what the driver can do. Optional for rolling deploys (absent = Phase 5b
   * behaviour). UI greys out what is missing ("Not offered by Nagad yet").
   */
  capabilities?: GatewayCapability[];
  /** Phase 8.9d: the callback URL to give the provider during onboarding (Nagad); null for the others. */
  callback_url?: string | null;
}
/**
 * `refund` / `refund_partial`: gateway refunds; `query`: status lookup; `webhook`: provider notifications;
 * `preauth` (pre-authorised advance) and `agreement` (tokenised checkout) are offered by no built driver yet.
 */
export type GatewayCapability = 'refund' | 'refund_partial' | 'query' | 'webhook' | 'preauth' | 'agreement';
/** Phase 8.9d (PHASE-8-9D §9.2): PEM keys are write-only; the hint is the merchant ID's last 4. */
export type NagadCredentialsInput = { merchant_id: string; merchant_number: string; merchant_private_key: string; pg_public_key: string };
export type BkashCredentialsInput = { app_key: string; app_secret: string; username: string; password: string };
export type SslcommerzCredentialsInput = { store_id: string; store_passwd: string };
export interface ConnectGatewayInput { mode: IntegrationMode; credentials: BkashCredentialsInput | SslcommerzCredentialsInput | NagadCredentialsInput }
export interface UpdateGatewayInput { revision: number; enabled?: boolean; is_default?: boolean }
export interface GatewayTestPayment { payment_id: string; redirect_url: string }

// ---------- Payments (extends 5a) ----------
export type PaymentProvider = 'cod' | 'manual' | GatewayProvider;
export type PaymentPurpose = 'order' | 'advance' | 'link' | 'exchange' | 'test';
export interface PaymentInitiation {
  payment_id: string; provider: GatewayProvider;
  status: 'redirect' | 'initiation_failed';
  redirect_url: string | null; amount: number; expires_at: string;
}
export interface StorefrontPaymentState {
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  provider: GatewayProvider; purpose: PaymentPurpose; amount: number;
  expires_at: string | null;                  // order hold end (pending_payment only)
  can_retry: boolean; can_switch_to_cod: boolean;
}
export interface StorefrontPaymentResult {
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  order_number: string; amount: number; currency: string; purpose: PaymentPurpose; shop_name: string;
}
export interface StorefrontPayInput { payment_method: PaymentMethod }

// ---------- Payment links ----------
export type PaymentLinkAmountKind = 'delivery_charge' | 'percent' | 'full' | 'custom';
export interface PaymentLink {
  id: string; order_id: string; amount_kind: PaymentLinkAmountKind; percent_bps: number | null;
  amount: number; currency: string; provider: GatewayProvider;
  status: 'active' | 'paid' | 'expired' | 'cancelled';
  url: string;                                // https://{primary_host}/pay/{token}
  expires_at: string; cancel_if_unpaid: boolean; sent_via: ('sms')[];
  paid_at: string | null; created_by: UserRef | null; created_at: string;
}
export interface CreatePaymentLinkInput {
  amount_kind: PaymentLinkAmountKind; percent_bps?: number | null; amount?: number | null;
  provider: GatewayProvider; expires_in_minutes: 120 | 360 | 1440 | 2880;
  cancel_if_unpaid: boolean; send_sms: boolean;
}
export interface PaymentLinkView {
  order_number: string; shop_name: string; amount: number; currency: string;
  provider: GatewayProvider; expires_at: string; status: 'active';
}

// ---------- Couriers ----------
export interface CourierSettings {
  pickup_location_id: string | null; parcel_description: string; default_weight_grams: number;
  pathao_store_id?: string | null; delivery_type?: 48 | 12; redx_pickup_store_id?: string | null;
}
export interface CourierAccount {
  provider: CourierProvider; status: IntegrationStatus; mode: IntegrationMode | null;
  credentials_hint: string | null; is_default: boolean; settings: CourierSettings;
  webhook_url: string | null; webhook_secret_hint: string | null;
  capabilities: ('bulk' | 'cancel' | 'areas' | 'quote' | 'webhook')[];
  last_synced_at: string | null; last_webhook_at: string | null; last_error_code: string | null;
  connected_by: UserRef | null; connected_at: string | null; revision: number;
}
export interface ConnectCourierInput {
  mode: IntegrationMode;
  credentials: { api_key: string; secret_key: string }
    | { client_id: string; client_secret: string; username: string; password: string }
    | { access_token: string };
  settings?: Partial<CourierSettings>;
}
export interface UpdateCourierInput { revision: number; settings?: Partial<CourierSettings>; is_default?: boolean }
export interface CourierArea { id: string; name: string; level: 'city' | 'zone' | 'area'; parent_id: string | null }

// ---------- Shipments (extends 5a Shipment) ----------
export type ShipmentStatus =
  | 'booking' | 'booked' | 'picked_up' | 'in_transit' | 'out_for_delivery' | 'on_hold' | 'delivery_failed'
  | 'delivered' | 'partially_delivered' | 'returning' | 'returned' | 'cancelled' | 'booking_failed' | 'shipped';
export type ShipmentProblem = 'delivery_failed' | 'on_hold' | 'returning' | 'unknown';
export type OrderReturnStatus = 'none' | 'requested' | 'partially_returned' | 'returned';
export interface ShipmentEvent {
  id: string; status: ShipmentStatus; provider_status: string | null; description: string | null;
  location: string | null; source: 'webhook' | 'poll' | 'user' | 'system'; occurred_at: string;
}
export interface ShipmentSummary extends Shipment {
  order: { id: string; number: string; customer_name: string; customer_phone: string; district: string; thana: string };
  age_days: number;
}
export interface ShipmentDetail extends ShipmentSummary {
  events: ShipmentEvent[];
  money: { collect_amount: number; delivery_fee_amount: number | null; cod_charge_amount: number | null; net_amount: number | null };
  parcel: { items_summary: string; weight_grams: number | null; pickup_location: string | null };
  can: { cancel: boolean; mark_cancelled: boolean; refresh: boolean };
}
export interface ShipmentListMeta extends PaginationMeta {
  counts: Record<'all' | CourierProvider | 'manual', number>;
  kpis: {
    in_transit: number; out_for_delivery_today: number; delivered_7d: number; delivery_rate_7d: number | null;
    problems: { total: number; delivery_failed: number; on_hold: number; returning: number };
    cod_held: { total_amount: number; by_provider: { provider: CourierProvider; amount: number; parcels: number }[] };
  };
  last_synced_at: string | null;
}
export interface ShipmentListFilters {
  provider?: (CourierProvider | 'manual')[]; status?: (ShipmentStatus | 'problems' | 'active' | 'final')[];
  booked_from?: string; booked_to?: string; q?: string; sort?: '-booked_at' | '-cod'; page?: number; per_page?: number;
}
export interface BookShipmentInput {
  provider: CourierProvider; pickup_location_id?: string | null; cod_amount?: number | null;
  weight_grams?: number | null; item_description?: string | null; note?: string | null; delivery_type?: 48 | 12;
  area?: { city_id: string | null; zone_id: string | null; area_id: string | null } | null; remember_area?: boolean;
}
export interface ShipmentBatch {
  id: string; provider: CourierProvider; status: 'queued' | 'running' | 'completed' | 'failed';
  total: number; booked: number; skipped: number; failed: number;
  results: { order_id: string; order_number: string; shipment_id: string | null; status: 'booked' | 'skipped' | 'failed'; reason: string | null }[];
  created_at: string; finished_at: string | null;
}

// ---------- Documents ----------
export type DocumentKind = 'invoice_a4' | 'receipt_80mm' | 'invoice_a5_two_up' | 'packing_slip' | 'label_4x6';
export interface DocumentTemplateConfig {
  show_logo: boolean; show_bin: boolean; show_product_names: boolean; show_prices: boolean; show_sku: boolean;
  language: 'en' | 'bn'; footer_text: string | null;
}
export interface DocumentTemplate {
  kind: DocumentKind; config: DocumentTemplateConfig; paper: { width_mm: number; height_mm: number | null; label: string };
  is_default: boolean; revision: number; updated_at: string | null;
}
export interface CreateDocumentInput { kind: DocumentKind; order_ids: string[]; language?: 'en' | 'bn' }
export interface StoreDocument {
  id: string; kind: DocumentKind; status: 'queued' | 'rendering' | 'ready' | 'failed' | 'expired';
  orders_count: number; pages: number | null; download_url: string | null; expires_at: string | null;
  error_code: string | null; created_at: string;
}

// ---------- Order changes ----------
export type EditItemsReason = 'customer_request' | 'out_of_stock' | 'wrong_item' | 'other';
export interface EditOrderItemsInput {
  revision: number; items: { id?: string | null; variant_id?: string | null; quantity: number }[];
  reason: EditItemsReason; note?: string | null; recalculate_shipping?: boolean;
  shipping_amount_override?: number | null; notify_customer?: boolean;
}
export interface OrderItemsQuote {
  lines: (Omit<OrderItem, 'id' | 'restocked_quantity'> & { id: string | null; change: 'unchanged' | 'changed' | 'added' | 'removed'; issue: CartLineIssue | null })[];
  subtotal_amount: number; discount_amount: number; shipping_amount: number; total_amount: number;
  previous_total_amount: number; due_amount: number; due_delta_amount: number; notices: string[];
}
export interface RestockInput { lines: { item_id: string; quantity: number }[]; note?: string | null }
export type ReturnType = 'return' | 'exchange';
export type ReturnStatus = 'requested' | 'approved' | 'received' | 'refunded' | 'exchanged' | 'rejected' | 'closed';
export type ReturnReason = 'wrong_size' | 'damaged' | 'wrong_item' | 'changed_mind' | 'refused_at_door' | 'other';
export interface ReturnItem {
  id: string; order_item_id: string; product_name: string; variant_title: string; image: MediaRef | null;
  quantity: number; amount: number; restocked_quantity: number;
  exchange_variant: { id: string; title: string; price_amount: number; available: number | null } | null;
}
export interface ReturnSummary {
  id: string; number: string; type: ReturnType; status: ReturnStatus; reason: ReturnReason; source: 'merchant' | 'courier';
  order: { id: string; number: string }; customer: { name: string; phone: string };
  items_preview: { product_name: string; variant_title: string; quantity: number }[];
  requested_amount: number; refunded_amount: number; courier: CourierProvider | 'manual' | null; created_at: string;
}
export interface ReturnEvent {
  id: string; type: 'created' | 'status_changed' | 'note' | 'refund' | 'restock';
  from_status: ReturnStatus | null; to_status: ReturnStatus | null;
  actor: { type: 'user' | 'customer' | 'system'; user: UserRef | null }; body: string | null; meta: Record<string, unknown>; created_at: string;
}
export interface ReturnRequest extends ReturnSummary {
  customer_note: string | null; pickup_tracking_code: string | null;
  checks: { tags_intact?: boolean; unused?: boolean; original_packaging?: boolean };
  items: ReturnItem[]; events: ReturnEvent[]; exchange_order: { id: string; number: string } | null;
  price_difference_amount: number | null;     // exchange: new total − credit
  allowed_transitions: ReturnStatus[]; revision: number;
}
export interface CreateReturnInput {
  type: ReturnType; reason: ReturnReason; customer_note?: string | null;
  lines: { order_item_id: string; quantity: number; exchange_variant_id?: string | null }[];
}
export interface ReceiveReturnInput {
  checks: { tags_intact: boolean; unused: boolean; original_packaging: boolean };
  lines: { return_item_id?: string; order_item_id?: string; restock_quantity: number; quantity?: number }[];
}
export interface ReturnListMeta extends PaginationMeta {
  counts: Record<'open' | ReturnStatus, number>;
  kpis: { open: number; return_rate_30d: number | null; money_lost_amount: number; restocked_units_month: number };
}
export interface ExchangeOrderInput {
  shipping_amount_override?: number | null;
  send_payment_link?: { provider: GatewayProvider; expires_in_minutes: 120 | 360 | 1440 | 2880 } | null;
}

// ==================== Phase 6: custom domains (PHASE-6-CONTRACT §6) ====================
export type DomainType = 'platform' | 'custom';
export type DomainFailureCode =
  | 'txt_missing' | 'txt_mismatch' | 'cname_missing' | 'cname_mismatch' | 'dns_error' | 'verification_timeout'
  | 'provider_error' | 'provider_blocked' | 'provider_moved' | 'ssl_validation_failed' | 'ssl_timeout' | 'ssl_lost'
  | 'suspended'
  | 'plan_limit';
export type DnsRecordStatus = 'pending' | 'ok' | 'missing' | 'mismatch';
export interface DomainDnsRecord {
  purpose: 'ownership' | 'routing';
  type: 'TXT' | 'CNAME';
  /** FQDN, e.g. "_storeplix-verify.shop.acme.com" */
  name: string;
  /** relative to the registrable domain: "@", "shop", "_storeplix-verify.shop" */
  name_relative: string;
  /** "sp-verify=<token>" or the CNAME target */
  value: string;
  status: DnsRecordStatus;
  /** values the resolvers returned at the last check (≤ 5, each ≤ 255 chars) */
  found: string[];
}
export type DomainSslStatus = 'none' | 'pending' | 'active' | 'failed';
export interface StoreDomain {
  id: string;
  /** lowercase ASCII (punycode) */
  hostname: string;
  /** Unicode form for display (equals hostname for ASCII names) */
  display_hostname: string;
  type: DomainType;
  status: DomainStatus;
  is_primary: boolean;
  is_apex: boolean;
  /** status === 'active' and the store is not suspended */
  routable: boolean;
  /** [] for platform rows */
  dns_records: DomainDnsRecord[];
  ssl_status: DomainSslStatus;
  verification_started_at: string | null;
  verified_at: string | null;
  activated_at: string | null;
  status_changed_at: string | null;
  last_checked_at: string | null;
  next_check_at: string | null;
  /** the 72 h / 24 h / 7-day deadline that applies now, else null */
  deadline_at: string | null;
  failure_code: DomainFailureCode | null;
  failure_message: string | null;
  /** include role, type, status and plan; all false for staff */
  can_recheck: boolean;
  can_make_primary: boolean;
  can_remove: boolean;
  created_at: string;
  updated_at: string;
}
export interface AddDomainInput { hostname: string }
export interface DomainListMeta {
  /** e.g. "customers.storeplix.com" */
  cname_target: string;
  /** "_storeplix-verify" */
  txt_prefix: string;
  can_add: boolean;
  feature_enabled: boolean;
  limit: { used: number; max: number | null };
}
/** GET /internal/domains/allowed (6.5, server-to-server only) */
export interface DomainAllowed { allowed: true }

// ==================== Phase 7: monetization (PHASE-7-CONTRACT §9) ====================
export type BillingInterval = 'month' | 'year';
export interface Plan {
  id: string; code: 'free' | 'starter' | 'growth' | (string & {}); name: string;
  price_amount: number; currency: string; interval: 'month' | 'year';
  limits: Record<LimitKey, number | null>; features: FeatureKey[];
  /** Phase 7 (P7-3): yearly price (10 × monthly); null = no yearly option (Free) */
  price_yearly_amount: number | null;
}
export interface SubscriptionScheduledChange { plan: Plan; interval: BillingInterval; effective_at: string }
export interface Subscription {
  id: string; status: SubscriptionStatus; plan: Plan;
  trial_ends_at: string | null; current_period_start: string | null; current_period_end: string | null;
  cancel_at_period_end: boolean;
  /** Phase 7 */
  billing_interval: BillingInterval;
  scheduled_change: SubscriptionScheduledChange | null;
  past_due_at: string | null; grace_ends_at: string | null; domain_grace_ends_at: string | null;
  open_invoice: BillingInvoiceSummary | null;
}
export interface FeatureAccess {
  plan_code: string; subscription_status: SubscriptionStatus; trial_ends_at: string | null;
  features: Record<FeatureKey, boolean>;
  limits: Record<LimitKey, { limit: number | null; used: number }>;
  /** Phase 7: end of the past_due grace (null unless past_due) and the custom-domain detach date (P7-16) */
  grace_ends_at: string | null; domain_grace_ends_at: string | null;
}

/** PHASE-8-9A P89A-9: `sms_credits` = an SMS credit pack (no plan, interval or subscription; `sms_credits` > 0). */
export type BillingInvoiceKind = 'new' | 'upgrade' | 'renewal' | 'sms_credits';
export type BillingInvoiceStatus = 'open' | 'paid' | 'void';
export type BillingVoidReason = 'superseded' | 'expired' | 'unpaid' | 'cancelled' | 'manual';
export interface BillingInvoiceLine {
  description: string; plan_code: string | null; interval: BillingInterval | null;
  period_start: string | null; period_end: string | null;
  quantity: number; unit_amount: number; amount: number;
}
export interface BillingInvoiceSummary {
  id: string; number: string; kind: BillingInvoiceKind; status: BillingInvoiceStatus;
  description: string; total_amount: number; currency: 'BDT';
  issued_at: string; due_at: string; paid_at: string | null; is_overdue: boolean; can_pay: boolean;
}
export interface BillingBillTo { name: string; address: string | null; email: string | null; phone: string | null }
export type BillingPaymentStatus = 'pending' | 'succeeded' | 'failed' | 'cancelled';
export interface BillingPayment {
  id: string; invoice_id: string; provider: GatewayProvider | 'manual'; status: BillingPaymentStatus;
  amount: number; currency: 'BDT';
  /** Only while pending and not expired; an https provider page (http://localhost fake page in dev). */
  redirect_url: string | null;
  failure_code: string | null; is_duplicate: boolean;
  created_at: string; expires_at: string; verified_at: string | null;
}
export interface BillingInvoice extends BillingInvoiceSummary {
  /** null for `kind = 'sms_credits'` (PHASE-8-9A P89A-9); always set for subscription kinds. */
  plan_code: string | null; interval: BillingInterval | null;
  /** PHASE-8-9A: credits granted when paid; null unless `kind = 'sms_credits'`. */
  sms_credits?: number | null;
  subtotal_amount: number; tax_amount: number; tax_rate_bps: number; credit_amount: number;
  lines: BillingInvoiceLine[]; bill_to: BillingBillTo;
  period_start: string | null; period_end: string | null;
  voided_at: string | null; void_reason: BillingVoidReason | null; paid_late: boolean;
  payments: BillingPayment[];
}
export interface BillingInvoiceListMeta extends PaginationMeta { providers: GatewayProvider[] }
export interface BillingQuoteInput { plan_code: string; interval: BillingInterval }
export type BillingChangeKind = 'new' | 'upgrade' | 'downgrade' | 'cancel';
export interface BillingDowngradeWarning {
  key: LimitKey | FeatureKey; used: number | null; limit: number | null; message: string;
}
export interface BillingQuote {
  kind: BillingChangeKind; plan: Plan; interval: BillingInterval;
  amount: number; credit_amount: number; currency: 'BDT';
  requires_payment: boolean; effective_at: string;
  period_start: string | null; period_end: string | null;
  lines: BillingInvoiceLine[]; warnings: BillingDowngradeWarning[];
}
export interface ChangePlanResult { subscription: Subscription; invoice: BillingInvoice | null }
export interface PayInvoiceInput { provider: GatewayProvider }

// ---------- Reports (PHASE-7-CONTRACT §6.3–6.4) ----------
export interface ReportRangeQuery { from?: string; to?: string }  // YYYY-MM-DD, store-local
export interface ReportMeta {
  from: string; to: string; previous_from: string; previous_to: string;
  timezone: string; currency: string; generated_at: string;
}
export interface SalesSummary {
  sales_amount: number; sold_orders_count: number; orders_count: number; orders_per_day: number;
  average_order_value_amount: number | null; items_per_order: number | null;
  cancelled_count: number; cancelled_rate: number | null; fake_cancelled_count: number;
}
export interface SalesReport {
  summary: SalesSummary; previous: SalesSummary;
  best_day: { date: string; sales_amount: number; orders_count: number } | null;
  weekend_share: number | null;
  daily: { date: string; orders_count: number; sold_orders_count: number; sales_amount: number }[];
  channels: { channel: OrderChannel; orders_count: number; sales_amount: number; share: number }[];
  top_products: { product_id: string | null; name: string; image: MediaRef | null; units: number; sales_amount: number; share: number }[];
  areas: {
    inside_dhaka_share: number | null;
    districts: { district_code: string; district_name: string; orders_count: number; sales_amount: number; share: number }[];
  };
}
/**
 * PHASE-7 §6.4 as amended by PHASE-8-7 §7.1: expenses count on their `spent_on` local date. `ad_spend_amount` = Σ
 * category `ads` (never null since 8.7); `other_expenses_amount` = Σ the other five categories; `total_cost_amount`
 * and `net_profit_amount` include both; `profit_before_expenses_amount` = the Phase 7 net profit.
 */
export interface ProfitSummary {
  revenue_amount: number; delivered_orders_count: number;
  product_cost_amount: number; delivery_cost_amount: number; cod_fee_amount: number;
  gateway_fee_amount: number | null; ad_spend_amount: number; other_expenses_amount: number;
  total_cost_amount: number; profit_before_expenses_amount: number; net_profit_amount: number; margin: number | null;
  profit_per_order_amount: number | null;
}
export interface ProfitReport {
  summary: ProfitSummary; previous: ProfitSummary;
  per_order: {
    order_value_amount: number; product_cost_amount: number; delivery_cost_amount: number;
    cod_fee_amount: number; gateway_fee_amount: number | null;
    /** PHASE-8-7 §7.1: floor(expense / delivered orders); `per_order` stays null with no delivered orders. */
    ad_spend_amount: number; other_expenses_amount: number;
    profit_amount: number;
  } | null;
  weekly: { week: string; week_start: string; revenue_amount: number; net_profit_amount: number; margin: number | null }[];
  daily: ({ date: string; orders_count: number } & Omit<ProfitSummary, 'delivered_orders_count' | 'profit_per_order_amount'>)[];
  /** `expenses_count` (PHASE-8-7): expense rows dated in the range. */
  data_quality: { items_without_cost: number; shipments_without_fee: number; expenses_count: number };
}
export interface DeliverySummary {
  parcels_count: number; delivered_count: number; returned_count: number; returning_count: number;
  in_progress_count: number; success_rate: number | null; return_rate: number | null;
  returning_charges_amount: number;
  avg_delivery_days: number | null; avg_delivery_days_inside_dhaka: number | null; avg_delivery_days_outside_dhaka: number | null;
}
export interface DeliveryReport {
  summary: DeliverySummary; previous: DeliverySummary;
  couriers: {
    provider: CourierProvider; parcels_count: number; delivered_share: number; returned_share: number;
    in_progress_share: number; avg_delivery_days: number | null; cod_held_amount: number;
  }[];
  returns_count: number;
  return_reasons: { reason: ReturnReason; count: number; share: number }[];
  weekly: { week: string; week_start: string; parcels_count: number; success_rate: number | null }[];
  returning: {
    shipment_id: string; order_id: string; order_number: string; customer_name: string; district_name: string | null;
    provider: CourierProvider; problem: string | null; last_location: string | null; last_event_at: string | null;
  }[];
  districts: { district_code: string; district_name: string; parcels_count: number; success_rate: number | null }[];
}

// ---------- Phase 8.1: super admin (PHASE-8-1-CONTRACT; openapi 1.9.0) ----------
/**
 * Phase 8.4: `api_key` = a call made through the external API (`actor.id` = key id, PHASE-8-4 §3).
 * Phase 8.6 (P86-20): `automation` = a store automation (`actor.id` = automation id, `actor.name` = automation name).
 */
export type AuditActorType = 'user' | 'system' | 'platform_user' | 'api_key' | 'automation';
export type PlatformRole = 'super_admin' | 'billing' | 'support' | 'read_only';
export type PlatformPermission =
  | 'view_merchants' | 'impersonate' | 'manage_billing' | 'manage_domains' | 'suspend' | 'manage_team'
  /** Phase 8.2 (PHASE-8-2 §2.1): super_admin, billing, read_only */
  | 'view_analytics'
  /** Amendment A1 (PHASE-8-1-AMENDMENT-ADMIN-2FA A1-4): super_admin only — platform settings (`/admin/settings/*`) */
  | 'manage_settings'
  /** Phase 8.9c (PHASE-8-9C §2.2, P89C-12): super_admin, support — `/admin/help-*` */
  | 'manage_help_content'
  /** Phase 8.9c (PHASE-8-9C §2.2, P89C-12): super_admin, support, billing — `/admin/support/*` */
  | 'manage_support'
  /** Phase 9a (PHASE-9A §2, P9A-30): every platform role — `/admin/health*`, incident reads */
  | 'view_system_health'
  /** Phase 9a (PHASE-9A §2, P9A-30): super_admin, support — open / edit / update / note / resolve incidents */
  | 'manage_incidents';
export type SuspensionReasonCode = 'unpaid' | 'fraud' | 'terms_violation' | 'merchant_request' | 'other';
export type AdminPlanChangeEffective = 'now' | 'next_renewal';
export type ImpersonationStatus = 'pending' | 'active' | 'ended' | 'expired';
export type AdminTenantStatus = 'active' | 'suspended';
export type AdminTenantTab = 'all' | 'active' | 'paying' | 'trial' | 'past_due' | 'suspended';
export type AdminDomainState = 'all' | 'dns_pending' | 'ssl_failing' | 'active' | 'suspended' | 'expired';

export interface AdminLoginInput { email: string; password: string }
export type AdminTotpInput = { login_token: string; code: string } | { login_token: string; recovery_code: string };
/** Amendment A1: `signed_in` = password-only sign-in while staff two-step sign-in is switched off. */
export type AdminLoginStepName = 'totp' | 'enroll' | 'signed_in';
/** A second step is needed (always the case while `staff_two_factor_required` is on; invitation accept always `enroll`). */
export interface AdminLoginStep { step: 'totp' | 'enroll'; login_token: string; expires_at: string }
/**
 * Amendment A1-3: the password alone signed the staff member in (setting off). Same session payload as the
 * `/admin/auth/totp` success (`AdminSession`: `user`, expiry times, `environment`, `security`) plus `step`.
 */
export interface AdminLoginSignedIn extends AdminSession { step: 'signed_in' }
/** `POST /admin/auth/login` answer — discriminate on `step`. */
export type AdminLoginResult = AdminLoginStep | AdminLoginSignedIn;
export interface TotpEnrollment { otpauth_uri: string; qr_svg: string; secret: string }
export interface PlatformUser {
  id: string; name: string; email: string; platform_role: PlatformRole; permissions: PlatformPermission[];
  totp_enrolled: boolean; recovery_codes_left: number;
}
/** Amendment A1-5: what the SPA needs to show the "two-step sign-in is off" banner. */
export interface AdminSessionSecurity { staff_two_factor_required: boolean }
/** `/admin/auth/me`, `/admin/auth/totp`, `/admin/auth/enroll` (POST) payload. */
export interface AdminSession {
  user: PlatformUser; session_expires_at: string; idle_expires_at: string;
  /** Amendment A1-5: the API's `APP_ENV` (`local`, `staging`, `production`, …). */
  environment: string;
  /** Amendment A1-5: effective platform security settings. */
  security: AdminSessionSecurity;
}
export interface PlatformInvitationLookup { email: string; role: PlatformRole; existing_user: boolean }
export interface AcceptPlatformInvitationInput { name?: string; password: string; password_confirmation?: string }

export interface AdminShopRef { id: string; name: string; slug: string }
export interface AdminOwner { id: string; name: string; email: string; phone: string | null }
export interface AdminTenantSummary {
  id: string; name: string; status: AdminTenantStatus;
  /** null while the merchant has not created their shop yet (onboarding) */
  store: { id: string; name: string; slug: string; status: 'draft' | 'active' | 'suspended'; primary_host: string } | null;
  owner: AdminOwner | null;
  plan_code: string; billing_interval: BillingInterval | null; subscription_status: SubscriptionStatus | null;
  trial_ends_at: string | null; current_period_end: string | null; created_at: string;
  /** Phase 8.2 (P82-16): last merchant-dashboard request by any member, 15-min resolution; null = never */
  last_active_at: string | null;
  /** Phase 8.2: snapshot on `as_of`; null when the tenant has no snapshot row yet */
  metrics: AdminTenantMetricsSummary | null;
}
export interface AdminTenantCounts { all: number; paying: number; trial: number; past_due: number; suspended: number }
export interface AdminTenant extends AdminTenantSummary {
  suspension: { suspended_at: string; reason_code: SuspensionReasonCode; store_status_before: 'draft' | 'active' } | null;
  subscription: Subscription | null;
  usage: { key: LimitKey; used: number; limit: number | null }[];
  member_count: number; domain_count: number; lifetime_paid_amount: number;
  open_invoice: AdminInvoiceSummary | null;
}
export interface AdminTenantMember {
  id: string | null; name: string | null; email: string; phone: string | null;
  role: TenantRole; role_name: string; status: 'active' | 'invited'; joined_at: string | null;
}
export interface AdminDomain {
  id: string; hostname: string; tenant: AdminShopRef; kind: 'platform' | 'custom'; status: DomainStatus;
  failure_code: DomainFailureCode | null; is_primary: boolean; dns_ok: boolean | null; ssl_ok: boolean | null;
  last_checked_at: string | null; created_at: string;
}
export interface AdminInvoiceSummary {
  id: string; number: string; tenant: AdminShopRef; kind: string; status: BillingInvoiceStatus;
  /** null for `kind = 'sms_credits'` (PHASE-8-9A) */
  plan_code: string | null;
  billing_interval: BillingInterval | null; total_amount: number; currency: 'BDT'; provider: string | null;
  issued_at: string; due_at: string | null; paid_at: string | null;
}
export interface AdminInvoice extends BillingInvoice {
  tenant: AdminShopRef;
  payments: (BillingPayment & { provider_reference: string | null; is_duplicate: boolean })[];
}
export interface AdminOverview {
  tenants: { total: number; active: number; suspended: number };
  subscriptions: { paying: number; trialing: number; free: number; past_due: number; by_plan: { plan_code: string; count: number }[] };
  past_due: { count: number; amount: number; currency: 'BDT' };
  open_invoices: number;
  domains: { active: number; pending: number; failing: number; suspended: number };
  active_impersonations: number;
  newest_tenants: AdminTenantSummary[];
}
export interface AdminSearchResult { tenants: AdminTenantSummary[]; domains: AdminDomain[]; invoices: AdminInvoiceSummary[] }
export interface AdminAuditEntry {
  id: string; action: string;
  actor: { type: AuditActorType; id: string | null; name: string | null; email: string | null };
  tenant: AdminShopRef | null;
  subject: { type: string; id: string } | null;
  reason: string | null; ip: string | null; user_agent: string | null;
  meta: Record<string, unknown> | null; impersonation_id: string | null; created_at: string;
  /** Phase 9d-B (PHASE-9D P9D-27): the 9a request id of the request that wrote the row; null for older rows and system jobs. */
  request_id: string | null;
  /** Phase 9d-B (P9D-15): hash-chain state of this row. */
  chain: AuditChainState;
  /** Phase 9d-B (P9D-21): before/after derived from `meta.diff` and legacy `from`/`to` / `changed` keys; [] when none. */
  changes: AuditChange[];
}
export interface CursorMeta { next_cursor: string | null; prev_cursor: string | null; per_page: number }

export interface Impersonation {
  id: string; status: ImpersonationStatus; staff: { id: string; name: string; email: string }; tenant: AdminShopRef;
  reason: string; ticket_ref: string | null; started_at: string | null; expires_at: string | null; ended_at: string | null;
  ended_by: 'staff' | 'expiry' | 'revoked' | null; request_count: number; created_at: string;
}
export interface ImpersonationTicket { id: string; url: string; ticket_expires_at: string }
/** `/auth/me` meta.impersonation (merchant app) */
export interface MeImpersonation {
  id: string; tenant_id: string; tenant_name: string; owner_name: string | null; reason: string; expires_at: string;
}
export interface ImpersonationStart { user: User; impersonation: MeImpersonation; session_expires_at: string }

export interface PlatformStaff {
  id: string; kind: 'user' | 'invitation'; name: string | null; email: string; role: PlatformRole;
  status: 'active' | 'invited' | 'disabled' | 'locked'; totp_enrolled: boolean; invited_at: string | null;
  /** invitations only */
  expires_at: string | null;
}
export interface PlatformInvitation { id: string; email: string; role: PlatformRole; expires_at: string; created_at: string }
export interface PlatformRoleMatrix {
  roles: PlatformRole[]; permissions: PlatformPermission[]; grants: Partial<Record<PlatformRole, PlatformPermission[]>>;
}
export interface PlatformTeamMeta {
  counts: { all: number; active: number; invited: number; disabled: number };
  matrix: PlatformRoleMatrix;
  /** Amendment A1: `totp_required` mirrors the effective `staff_two_factor_required` (was always `true`). */
  security: { totp_required: boolean; ip_allowlist_enabled: boolean; session_idle_minutes: number; impersonation_minutes: number };
}

/** Amendment A1-4: `GET|PATCH /admin/settings/security` (`manage_settings`). */
export type PlatformSettingSource = 'setting' | 'default';
export interface PlatformSecuritySettings {
  /** Effective value: the stored setting, else `environment_default`. */
  staff_two_factor_required: boolean;
  /** `ADMIN_TWO_FACTOR_REQUIRED`, else false only when `APP_ENV=local`. */
  environment_default: boolean;
  /** `setting` = a super admin stored a value; `default` = nothing stored, the environment default applies. */
  source: PlatformSettingSource;
  updated_at: string | null;
  updated_by: { id: string; name: string } | null;
}
/** 422 `invalid_password` when `current_password` is wrong. Audit `admin.settings_updated` `{key, from, to}`. */
export interface UpdatePlatformSecuritySettingsInput { staff_two_factor_required: boolean; current_password: string }
export type PlatformSettingsErrorCode = 'invalid_password';
export type PlatformSettingsAuditAction = 'admin.settings_updated';
export const PLATFORM_SETTINGS_AUDIT_ACTIONS: readonly PlatformSettingsAuditAction[] = ['admin.settings_updated'];

export interface AdminSuspendInput { reason_code: SuspensionReasonCode; reason: string; notify: boolean }
export interface AdminReactivateInput { reason: string; notify: boolean }
export interface AdminQuoteInput { plan_code: string; interval: BillingInterval; effective: AdminPlanChangeEffective }
export interface AdminChangePlanInput extends AdminQuoteInput { reason: string; notify: boolean }
export interface AdminExtendInput { days: number; reason: string }
export interface AdminMarkPaidInput { reference: string; reason: string }
export interface AdminReasonInput { reason: string }
export interface CreateImpersonationInput { reason: string; ticket_ref?: string | null }
export interface InvitePlatformStaffInput { email: string; role: PlatformRole }
export interface UpdatePlatformStaffInput { role: PlatformRole; reason: string }

/** Phase 8.1 (P8-12): the whole `/storefront/config` answer for a suspended shop. */
export interface StorefrontSuspended { availability: 'suspended' }
export type StorefrontConfigResponse = StorefrontConfig | StorefrontSuspended;
export function isStorefrontSuspended(c: StorefrontConfigResponse): c is StorefrontSuspended {
  return (c as StorefrontSuspended).availability === 'suspended';
}

// ---------- Phase 8.2: platform analytics (PHASE-8-2-CONTRACT; openapi 1.10.0) ----------
/** Money: integer paisa (BDT). Rates/shares: fractions in [0, 1], 4 decimals. Days and months are Asia/Dhaka. */
export type AnalyticsRange = '30d' | 'quarter' | '12m' | 'custom';
export type AnalyticsGranularity = 'day' | 'week' | 'month';
export interface AnalyticsQuery { range?: AnalyticsRange; from?: string; to?: string; granularity?: AnalyticsGranularity }
export type AdminTenantSort =
  | '-created_at' | 'created_at' | 'name' | '-name' | 'current_period_end' | '-current_period_end'
  | '-mrr' | 'mrr' | '-gmv_30d' | '-orders_30d' | '-last_active_at' | 'last_active_at';
export interface AnalyticsMeta {
  /** latest computed Dhaka day; null before the first nightly run */
  as_of: string | null; computed_at: string | null; data_starts_on: string | null;
  timezone: 'Asia/Dhaka'; currency: 'BDT';
  range: AnalyticsRange; granularity: AnalyticsGranularity;
  from: string; to: string; previous_from: string; previous_to: string;
}
export interface AdminTenantMetricsSummary { as_of: string; mrr_amount: number; is_comp: boolean; orders_30d: number; gmv_30d_amount: number }
export interface AnalyticsPlanRef { code: string; name: string; sort: number; monthly_price_amount: number }
export interface AnalyticsPlanCount { plan_code: string; plan_name: string; count: number }
export interface AnalyticsMrrPoint { bucket_start: string; bucket_end: string; mrr_amount: number | null; by_plan: Record<string, number> }
export interface AdminAnalyticsOverview {
  mrr: { amount: number | null; previous_amount: number | null; arr_amount: number | null };
  active_shops: {
    total: number | null; paying: number | null; trialing: number | null; comp: number | null; free: number | null;
    past_due: number | null; previous_total: number | null;
  };
  trial_conversion: { rate: number | null; previous_rate: number | null; converted: number; ended: number; trialing_now: number | null };
  gmv: {
    amount: number | null; previous_amount: number | null; orders_count: number | null; previous_orders_count: number | null;
    aov_amount: number | null;
  };
  revenue_churn: {
    rate: number | null; previous_rate: number | null; churned_amount: number | null; cancellations: number | null;
    opening_mrr_amount: number | null;
  };
  mrr_series: AnalyticsMrrPoint[];
  plan_mix: AnalyticsPlanCount[];
  plans: AnalyticsPlanRef[];
}
export interface AnalyticsAmountPair { amount: number | null; previous_amount: number | null }
/** P82-9: money fields are null together when the window lacks snapshots (then `counts` is null too). */
export interface MrrMovementBucket {
  bucket_start: string; bucket_end: string;
  opening_mrr_amount: number | null; new_amount: number | null; expansion_amount: number | null;
  contraction_amount: number | null; churned_amount: number | null; net_new_amount: number | null;
  closing_mrr_amount: number | null;
  counts: { new: number; expansion: number; contraction: number; churned: number } | null;
}
/** P82-14: cohort = Dhaka month (YYYY-MM) of the first paid invoice; retention[k] = month cohort+k */
export interface RetentionCohort { cohort: string; size: number; retention: (number | null)[] }
export interface RevenueByPlanRow {
  plan_code: string; plan_name: string; monthly_price_amount: number;
  /** paying shops on the plan; Free row = free shops */
  shops: number | null;
  mrr_amount: number | null; previous_mrr_amount: number | null; share: number | null; yearly_share: number | null;
}
export interface TopPayingMerchant {
  tenant: AdminShopRef; primary_host: string | null; plan_code: string; billing_interval: BillingInterval | null;
  last_payment_provider: 'bkash' | 'sslcommerz' | 'manual' | null;
  orders_30d: number; mrr_amount: number; customer_since: string | null; lifetime_paid_amount: number;
}
export interface AdminRevenueReport {
  kpis: {
    mrr: AnalyticsAmountPair; arr: AnalyticsAmountPair;
    net_new_mrr: AnalyticsAmountPair & {
      new_amount: number | null; expansion_amount: number | null; contraction_amount: number | null; churned_amount: number | null;
    };
    churned_mrr: AnalyticsAmountPair & {
      rate: number | null; previous_rate: number | null; opening_mrr_amount: number | null; count: number | null;
    };
    arpa: AnalyticsAmountPair & { paying: number | null };
    ltv: { amount: number | null; lifetime_months: number | null };
  };
  movement: MrrMovementBucket[];
  cohorts: { rows: RetentionCohort[]; m3_average: number | null };
  by_plan: {
    rows: RevenueByPlanRow[];
    total: { shops: number | null; paying: number | null; mrr_amount: number | null; previous_mrr_amount: number | null };
  };
  trial_funnel: {
    signed_up: number; store_published: number; trial_ended: number; converted: number;
    trial_to_paid_rate: number | null; signup_to_paid_rate: number | null; median_days_to_paid: number | null;
  };
  top_merchants: TopPayingMerchant[];
}
export interface AdminTenantMetrics {
  mrr_amount: number | null; is_comp: boolean; plan_code: string | null; billing_interval: BillingInterval | null;
  orders_30d: number | null; previous_orders_30d: number | null;
  gmv_30d_amount: number | null; previous_gmv_30d_amount: number | null; aov_30d_amount: number | null;
  avg_orders_per_day_30d: number | null; gmv_month_amount: number | null; paid_12m_amount: number;
  /** 12 Dhaka months ending with as_of's month, oldest first */
  monthly: { month: string; gmv_amount: number | null; orders_count: number | null }[];
}

// ---------- Phase 8.4: developer API keys + outbound webhooks (PHASE-8-4-CONTRACT §2, §6; openapi 1.12.0) ----------
/** §2.2 scopes, UI order. `*:write` implies the matching `*:read`. */
export type ApiScope =
  | 'orders:read' | 'orders:write' | 'products:read' | 'products:write' | 'inventory:read' | 'inventory:write'
  | 'customers:read';
export const API_SCOPES: readonly ApiScope[] = [
  'orders:read', 'orders:write', 'products:read', 'products:write', 'inventory:read', 'inventory:write', 'customers:read',
];
export type ApiScopeGroup = 'orders' | 'products' | 'inventory' | 'customers';
/** GET /api-scopes item. `backing_permission` null = base access (any member); `grantable` is for the signed-in actor (P84-5). */
export interface ApiScopeInfo {
  key: ApiScope; label: string; group: ApiScopeGroup; backing_permission: PermissionKey | null;
  implies: ApiScope[]; grantable: boolean;
}
/** P84-14: active (non-revoked) keys per tenant; endpoints per store. External API: 120 requests / minute per key. */
export const DEVELOPER_LIMITS = { api_keys: 10, webhook_endpoints: 5, external_requests_per_minute: 120 } as const;

export type ApiKeyStatus = 'active' | 'revoked';
export interface ApiKey {
  id: string; name: string;
  /** first 12 chars, e.g. `sp_live_ab12` */
  prefix: string; last_four: string;
  /** e.g. `sp_live_••••7f2a` */
  masked: string;
  scopes: ApiScope[]; include_costs: boolean; status: ApiKeyStatus; created_at: string;
  created_by: { id: string; name: string } | null; last_used_at: string | null; revoked_at: string | null;
}
/** POST /api-keys (201) only: `plain_key` (`sp_live_` + 40 base62) is never returned again. */
export interface ApiKeyCreated extends ApiKey { plain_key: string }
export interface CreateApiKeyInput { name: string; scopes: ApiScope[]; include_costs?: boolean }
/** Rename only. */
export interface UpdateApiKeyInput { name: string }
/** GET /external/me (API-key auth). */
export interface ApiKeyIdentity {
  id: string; name: string; scopes: ApiScope[]; tenant_id: string;
  store: { id: string; name: string; currency: string };
}

/** §4.1 subscribable events, UI order (Figma "Events you can send"). `ping` exists only on test deliveries. */
export type WebhookEventType =
  | 'order.created' | 'order.confirmed' | 'order.cancelled' | 'order.paid' | 'shipment.updated' | 'shipment.delivered'
  | 'return.received' | 'product.updated' | 'stock.low' | 'customer.created';
export const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[] = [
  'order.created', 'order.confirmed', 'order.cancelled', 'order.paid', 'shipment.updated', 'shipment.delivered',
  'return.received', 'product.updated', 'stock.low', 'customer.created',
];
export type WebhookDeliveryEventType = WebhookEventType | 'ping';
export interface WebhookEventTypeInfo { key: WebhookEventType; label: string; description: string }
export const WEBHOOK_API_VERSION = '2026-12-01';

export type WebhookDisabledReason = 'manual' | 'failing';
export interface WebhookEndpoint {
  id: string; url: string; description: string | null; events: WebhookEventType[]; is_active: boolean;
  disabled_reason: WebhookDisabledReason | null; failing_since: string | null; last_delivery_at: string | null;
  /** HTTP status of the last attempt (null = none yet or no response) */
  last_status: number | null;
  /** 0–100, one decimal; null when there were no deliveries in the last 7 days */
  success_rate_7d: number | null;
  created_at: string; updated_at: string;
}
export interface CreateWebhookEndpointInput { url: string; events: WebhookEventType[]; description?: string | null }
export interface UpdateWebhookEndpointInput {
  url?: string; events?: WebhookEventType[]; description?: string | null; is_active?: boolean;
}

export interface WebhookSecret {
  last_four: string;
  /** e.g. `whsec_••••3kQ9` */
  masked: string;
  rotated_at: string | null;
  /** the previous secret still signs (second `v1=`) until this time; null when no overlap */
  previous_expires_at: string | null;
}
/** reveal / rotate: `secret` = `whsec_` + 32 base62. After rotate it is the new secret (shown once). */
export interface WebhookSecretRevealed extends WebhookSecret { secret: string }

export type WebhookDeliveryStatus = 'pending' | 'retrying' | 'succeeded' | 'failed';
export type WebhookDeliveryErrorCode =
  | 'timeout' | 'connection_failed' | 'url_not_allowed' | 'http_error' | 'plan' | 'endpoint_disabled';
export interface WebhookDelivery {
  id: string; endpoint_id: string; event_id: string; event_type: WebhookDeliveryEventType;
  /** e.g. order number `GS-1048` */
  subject_label: string | null;
  status: WebhookDeliveryStatus; attempts: number; next_attempt_at: string | null; last_attempt_at: string | null;
  response_status: number | null; error_code: WebhookDeliveryErrorCode | null; duration_ms: number | null;
  created_at: string;
}
/** §4.2 body (same event `id` across resends). `data.object` = the external-API resource of the subject. */
export interface WebhookPayload {
  id: string; type: WebhookDeliveryEventType; /** `2026-12-01` (WEBHOOK_API_VERSION) */ api_version: string; created_at: string;
  store_id: string; data: { object: Record<string, unknown> };
}
export interface WebhookDeliveryDetail extends WebhookDelivery {
  payload: WebhookPayload;
  /** sent headers; `X-Storeplix-Signature` value redacted */
  request_headers: Record<string, string>;
  response_body_excerpt: string | null;
}
export interface WebhookDeliveryFilters {
  endpoint_id?: string; status?: WebhookDeliveryStatus; event_type?: WebhookDeliveryEventType; cursor?: string;
}
export interface WebhookResendFailedResult { count: number }

// ---------- Phase 8.5: marketing campaigns SMS + email (PHASE-8-5-CONTRACT §3–§6; openapi 1.13.0) ----------
/** P85-1: one channel per campaign. WhatsApp is out of scope (hidden). */
export type MarketingChannel = 'sms' | 'email';
export type CampaignChannel = MarketingChannel;
export const CAMPAIGN_CHANNELS: readonly CampaignChannel[] = ['sms', 'email'];
/** Campaign language: SMS footer, `{name}` fallback ("গ্রাহক" / "there"). */
export type CampaignLanguage = 'bn' | 'en';
/** P85-17 state machine: `draft → scheduled → sending → sent`; `draft|scheduled|sending → cancelled`; `scheduled|sending → failed`. */
export type CampaignStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'cancelled' | 'failed';
export const CAMPAIGN_STATUSES: readonly CampaignStatus[] = ['draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed'];
export type CampaignFailureReason = 'limit' | 'plan' | 'store_unavailable' | 'no_recipients';

/** §3.2 predefined segments (UI order). No saved/custom segments in 8.5 (Q143). */
export type CampaignSegment = 'all' | 'repeat_inactive' | 'vip' | 'new_customers' | 'one_time' | 'district' | 'tag';
export const CAMPAIGN_SEGMENTS: readonly CampaignSegment[] = [
  'all', 'repeat_inactive', 'vip', 'new_customers', 'one_time', 'district', 'tag',
];
/** §3.2 parameter defaults and bounds (server validates; WEB pre-fills). `vip.min_spent_amount` is minor units. */
export const CAMPAIGN_SEGMENT_PARAMS = {
  repeat_inactive: { min_orders: { default: 2, min: 2, max: 20 }, inactive_days: { default: 60, min: 14, max: 365 } },
  vip: { min_spent_amount: { default: 2_000_000, min: 1 } },
  new_customers: { days: { default: 30, min: 1, max: 365 } },
  district: { districts: { min: 1, max: 10 } },
  tag: { tag: { min_length: 1, max_length: 40 } },
} as const;
export interface CampaignAudienceExclude {
  /** risk tier `risky` (PHASE-8-8 P88-4; was P85-25) */
  risky: boolean;
  /** null or 1–60 (Figma default 7) */
  ordered_within_days: number | null;
}
/**
 * `audience` jsonb (§3.2). `params` is always present (`{}` for `all` / `one_time`). Unknown keys → 422.
 * Opted-out and ineligible customers (P85-3) are always excluded — not a flag.
 */
export type CampaignAudience = (
  | { segment: 'all'; params: Record<string, never> }
  | { segment: 'repeat_inactive'; params: { min_orders: number; inactive_days: number } }
  | { segment: 'vip'; params: { min_spent_amount: number } }
  | { segment: 'new_customers'; params: { days: number } }
  | { segment: 'one_time'; params: Record<string, never> }
  | { segment: 'district'; params: { districts: string[] } }
  | { segment: 'tag'; params: { tag: string } }
) & { exclude: CampaignAudienceExclude };

/** §1 limits the UI mirrors (server is authoritative). */
export const CAMPAIGN_LIMITS = {
  name_max: 80,
  /** P85-18: SMS parts incl. the `"{shop}: "` prefix and the opt-out footer */
  sms_max_parts: 5,
  /** shop name in the SMS prefix is truncated to this many chars */
  sms_prefix_shop_name_max: 20,
  email_subject_max: 150,
  email_body_max: 5000,
  /** P85-16 */
  schedule_min_lead_minutes: 5,
  schedule_max_days: 90,
  /** P85-15 quiet hours, store time: no start from 21:00 until 09:00 */
  quiet_hours: { from: '21:00', to: '09:00' },
  /** P85-27 */
  non_terminal_per_store: 50,
  sending_per_store: 3,
  /** P85-26 test sends per user per hour */
  test_sends_per_hour: 5,
  /** P85-21 attribution window */
  attribution_days: 7,
} as const;

/** Merge fields (P85-20). Anything else in `{…}` → 422 `campaign_unknown_merge_field`. */
export type CampaignMergeField = '{name}' | '{coupon}' | '{shop_link}' | '{product}';
export const CAMPAIGN_MERGE_FIELDS: readonly CampaignMergeField[] = ['{name}', '{coupon}', '{shop_link}', '{product}'];

export interface CampaignStats {
  recipients: number; sent: number; failed: number; skipped: number; unsubscribed: number;
  /** SMS parts sent (0 for email) */
  parts_sent: number;
  /** attributed orders (P85-21), cancelled excluded */
  orders: number; revenue_amount: number; currency: string;
}
/** `CampaignListItem` = `Campaign` without `body` / `subject` / `audience` (§6.2). */
export interface CampaignListItem {
  id: string; name: string; channel: CampaignChannel; language: CampaignLanguage; status: CampaignStatus;
  /** server-rendered segment label in the campaign language, e.g. "Bought 2+ times, inactive 60 days" */
  audience_label: string;
  coupon: { id: string; code: string } | null;
  product: { id: string; name: string; slug: string } | null;
  scheduled_at: string | null; started_at: string | null; completed_at: string | null; cancelled_at: string | null;
  failure_reason: CampaignFailureReason | null;
  stats: CampaignStats;
  created_by: UserRef | null; created_at: string; updated_at: string; revision: number;
}
export interface Campaign extends CampaignListItem {
  audience: CampaignAudience;
  /** merchant text with merge fields; never includes the auto prefix/footer */
  body: string;
  /** email only (null for SMS) */
  subject: string | null;
}
export interface CreateCampaignInput {
  name: string; channel: CampaignChannel; language: CampaignLanguage; audience: CampaignAudience; body: string;
  /** required for email (1–150, no CR/LF), must be null/absent for SMS */
  subject?: string | null;
  coupon_id?: string | null; product_id?: string | null;
  /**
   * Remembered schedule time. Stored on a draft (no effect until `/schedule`); on a `scheduled` campaign a change is
   * re-validated (P85-15/16, allowance P85-14).
   */
  scheduled_at?: string | null;
}
/** PATCH — `draft` / `scheduled` only (else 409 `invalid_state_transition`); `revision` required (409 `revision_conflict`). */
export interface UpdateCampaignInput extends Partial<CreateCampaignInput> { revision: number }
export interface CampaignListFilters {
  status?: CampaignStatus[]; channel?: CampaignChannel; q?: string;
  sort?: '-created_at' | '-started_at'; page?: number; per_page?: number;
}
export interface ScheduleCampaignInput { scheduled_at: string }
/** POST /campaigns/{id}/test → 202 */
export interface CampaignTestResult { to_masked: string }

/** POST /campaigns/audience-preview (§3.3). Counts are an estimate; the snapshot at send start is authoritative. */
export interface AudiencePreviewInput { channel: CampaignChannel; audience: CampaignAudience }
export interface AudiencePreview {
  /** segment size before exclusions */
  matched: number;
  excluded: { risky: number; recent_orders: number; opted_out: number; no_address: number; not_eligible: number };
  recipients: number;
  /**
   * percent of `recipients`, one decimal. PHASE-8-8 §6.6: tiers per P88-4; tier `new` (no parcels) is counted in
   * `good` ("campaigns treat new like good"), so the shape keeps three keys.
   */
  risk_breakdown: Record<Exclude<RiskTier, 'new'>, number>;
}

export type SmsEncoding = 'gsm7' | 'ucs2';
export interface CampaignEstimateInput {
  channel: CampaignChannel; language: CampaignLanguage; body: string; subject?: string | null;
  audience: CampaignAudience; coupon_id?: string | null; product_id?: string | null;
}
/**
 * POST /campaigns/estimate. SMS: parts of the rendered sample (20-char sample name, prefix + footer included).
 * Email: `parts_per_recipient` 1, `total_parts` = emails, `encoding` null, `characters` = body length.
 */
export interface CampaignEstimate {
  recipients: number; parts_per_recipient: number; total_parts: number; encoding: SmsEncoding | null; characters: number;
  /** the channel's monthly allowance (`campaign_sms_per_month` parts / `campaign_emails_per_month`); null limit = unlimited */
  allowance: {
    limit: number | null; used: number; remaining: number | null; after: number | null;
    /**
     * PHASE-8-9A P89A-6 (1.23.0): SMS credits usable after the allowance (0 for email, a 0-allowance plan, or unlimited).
     * The campaign fits when `total_parts ≤ remaining + credits`; optional for older servers.
     */
    credits?: number;
  };
}

export type CampaignRecipientStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'skipped' | 'unknown';
/** contract name */
export type RecipientStatus = CampaignRecipientStatus;
/** §4.3 send-time checks */
export type SkipReason =
  | 'opted_out' | 'customer_deleted' | 'address_changed' | 'not_eligible' | 'cancelled' | 'plan' | 'store_unavailable';
export type CampaignRecipientErrorCode = 'provider_error' | 'invalid_address';
export interface CampaignRecipient {
  id: string; customer: { id: string; name: string } | null;
  /** `+880 17•• •••123` / `n•••@gmail.com` — never the full address */
  masked_address: string;
  status: CampaignRecipientStatus; skip_reason: SkipReason | null; error_code: CampaignRecipientErrorCode | null;
  parts: number; sent_at: string | null; unsubscribed_at: string | null;
  attributed_order: { id: string; number: string; total_amount: number } | null;
}
export interface CampaignRecipientFilters {
  status?: CampaignRecipientStatus[]; skip_reason?: SkipReason[]; cursor?: string;
}

export type MarketingRange = '7d' | '30d' | '90d';
export interface MarketingOverview {
  range: MarketingRange;
  kpis: {
    /** P85-22: non-cancelled orders in range with a coupon redemption or a campaign conversion (each once) */
    revenue_amount: number;
    /** vs the previous range of the same length; null when the previous range had no revenue */
    revenue_change_pct: number | null;
    campaign_orders: number;
    /** percent of all orders in range, one decimal */
    campaign_orders_share_pct: number;
    /** campaign messages (SMS recipients + emails) sent in range */
    messages_sent: number;
    unsubscribes: number;
    /** Phase 8.6 (P86-15): `automation_conversions` in range (non-cancelled orders) */
    carts_recovered: number;
    /** Phase 8.6: revenue of those orders; also included in `revenue_amount` (each order once) */
    recovered_revenue_amount: number;
  };
  /**
   * 8 weeks, oldest first; `week_start` = ISO-week Monday (`YYYY-MM-DD`, store tz), as in reports.
   * Phase 8.6: `recovery_amount` = automation-conversion revenue that week ("Cart recovery" series).
   */
  series: { week_start: string; coupons_amount: number; campaigns_amount: number; recovery_amount: number }[];
  /** top 4 active coupons by revenue */
  active_coupons: {
    id: string; code: string; type: CouponType; percent_bps: number | null; amount: number | null;
    ends_at: string | null; used_count: number; usage_limit: number | null; revenue_amount: number;
  }[];
  /** latest 5 */
  recent_campaigns: CampaignListItem[];
  /** Phase 8.6: `automations` = automations with status `on` (Automations tab count) */
  counts: { coupons: number; campaigns: number; automations: number };
  currency: string;
}

// Consent + opt-out (§4)
export type SuppressionSource = 'link' | 'merchant' | 'import';
export type CustomerMarketingStatus = 'subscribed' | 'unsubscribed' | 'not_eligible' | 'no_address';
/**
 * `Customer.marketing` (§4.1, computed). `unsubscribed_source` is per channel (null when that channel is not suppressed):
 * `link` = by the customer (merchant can't remove), `merchant` = by you ("Allow again").
 */
export interface CustomerMarketing {
  sms: CustomerMarketingStatus; email: CustomerMarketingStatus;
  unsubscribed_sms_at: string | null; unsubscribed_email_at: string | null;
  unsubscribed_source: { sms: SuppressionSource | null; email: SuppressionSource | null };
}
export interface MarketingOptOutInput { channel: MarketingChannel }

/** Storefront GET/POST /storefront/unsubscribe/{code} (§4.2). */
export interface UnsubscribeStatus {
  channel: MarketingChannel;
  masked_address: string;
  status: 'subscribed' | 'unsubscribed';
  /** a test-send code: POST changes nothing */
  is_test: boolean;
  store_name: string;
}
export type UnsubscribeAction = 'unsubscribe' | 'resubscribe';
export interface UnsubscribeInput { action: UnsubscribeAction; one_click?: boolean }
/** `^[A-Za-z0-9]{10}$` */
export const UNSUBSCRIBE_CODE_PATTERN = /^[A-Za-z0-9]{10}$/;

/** GET /dev/stores/{store}/message-sink (non-production only, `CAMPAIGNS_DEV_SINK=true`; 404 otherwise). Newest first, ≤ 200. */
export interface DevSinkMessage {
  channel: MarketingChannel; to: string; subject: string | null;
  /** full rendered SMS text, or the email plain-text part */
  text: string;
  unsubscribe_url: string; campaign_id: string | null; is_test: boolean; created_at: string;
  /** Phase 8.6 (§8): set for automation messages (then `campaign_id` is null); null for campaign messages */
  automation_id: string | null;
}

/** Audit actions written by Phase 8.5 (§6.1). `AuditLog.action` stays `string`; this lists the new values. */
export type CampaignAuditAction =
  | 'campaign.created' | 'campaign.deleted' | 'campaign.test_sent' | 'campaign.scheduled' | 'campaign.sent'
  | 'campaign.unscheduled' | 'campaign.cancelled' | 'customer.marketing_opted_out' | 'customer.marketing_opt_out_removed';
export const CAMPAIGN_AUDIT_ACTIONS: readonly CampaignAuditAction[] = [
  'campaign.created', 'campaign.deleted', 'campaign.test_sent', 'campaign.scheduled', 'campaign.sent',
  'campaign.unscheduled', 'campaign.cancelled', 'customer.marketing_opted_out', 'customer.marketing_opt_out_removed',
];

// ---------- Phase 8.6: automations + checkout recovery (PHASE-8-6-CONTRACT §3–§9; openapi 1.14.0) ----------
/** P86-2: the fixed recipe catalogue, UI order. One automation per recipe per store (P86-1). */
export type RecipeKey = 'checkout_recovery' | 'thank_you' | 'vip_tag' | 'return_flag' | 'low_stock';
export const RECIPE_KEYS: readonly RecipeKey[] = ['checkout_recovery', 'thank_you', 'vip_tag', 'return_flag', 'low_stock'];
/** `draft → on ⇄ off`. Only a `draft` (never run) can be deleted. */
export type AutomationStatus = 'draft' | 'on' | 'off';
export const AUTOMATION_STATUSES: readonly AutomationStatus[] = ['draft', 'on', 'off'];
/** P86-17: `plan` = the store's plan lacks `sms_automation`; settings and toggle state are kept, no runs are created. */
export type AutomationPausedReason = 'plan';
/** §4.1 trigger keys (`AutomationRun.trigger`). */
export type AutomationTrigger = 'checkout.abandoned' | 'order.delivered' | 'return.received' | 'stock.low';
export const RECIPE_TRIGGERS: Readonly<Record<RecipeKey, AutomationTrigger>> = {
  checkout_recovery: 'checkout.abandoned',
  thank_you: 'order.delivered',
  vip_tag: 'order.delivered',
  return_flag: 'return.received',
  low_stock: 'stock.low',
};

/** §1/§8 limits the UI mirrors (server is authoritative). */
export const AUTOMATION_LIMITS = {
  name_max: 80,
  /** P86-7: SMS parts incl. the shop prefix and opt-out footer (campaigns allow 5) */
  sms_max_parts: 3,
  email_subject_max: 150,
  email_body_max: 3000,
  /** P86-9 quiet hours, store time, always on (not a merchant toggle) */
  quiet_hours: { from: '21:00', to: '09:00' },
  /** P86-10: automation marketing messages per (store, channel, address) per rolling 24 h, across automations */
  frequency_cap_per_24h: 2,
  /** §5 */
  max_conditions: 5,
  /** P86-22 test messages per user per hour */
  test_sends_per_hour: 5,
  /** §9.1 dry runs per user per minute */
  dry_runs_per_minute: 30,
  /** P86-6 / Q162 */
  run_retention_days: 90,
  conversion_retention_months: 13,
  /** P86-15/P86-11: recovery flow sends at most this many messages per run */
  recovery_max_messages: 2,
  tag_max: 40,
} as const;

/** §3 recipe parameters: defaults and bounds (server validates; WEB pre-fills). Durations are integers. */
export const RECIPE_PARAMS = {
  checkout_recovery: {
    delay_minutes: { default: 30, min: 15, max: 180, options: [15, 30, 60, 120, 180] },
    wait_hours: { default: 24, min: 6, max: 48 },
    exit_days: { default: 3, min: 1, max: 7 },
  },
  thank_you: { delay_hours: { default: 0, min: 0, max: 72 } },
  vip_tag: { min_delivered: { default: 5, min: 2, max: 50 }, tag: { default: 'VIP', min_length: 1, max_length: 40 } },
  return_flag: { tag: { default: 'Returned', min_length: 1, max_length: 40 } },
  low_stock: {},
} as const;

/** §8 merge fields per recipe. Anything else in `{…}` → 422 `campaign_unknown_merge_field`. */
export type AutomationMergeField = '{name}' | '{shop_link}' | '{coupon}' | '{product}' | '{cart_link}' | '{order_no}';
export const RECIPE_MERGE_FIELDS: Readonly<Record<RecipeKey, readonly AutomationMergeField[]>> = {
  checkout_recovery: ['{name}', '{cart_link}', '{product}', '{coupon}', '{shop_link}'],
  thank_you: ['{name}', '{order_no}', '{product}', '{shop_link}'],
  vip_tag: ['{name}', '{coupon}', '{shop_link}'],
  return_flag: [],
  low_stock: [],
};

/**
 * One customer message in `settings` (§3). `subject` is required for `email` (1–150, no CR/LF) and null for `sms`.
 * `body` never includes the automatic shop prefix / opt-out footer.
 */
export interface AutomationMessage {
  channel: MarketingChannel; language: CampaignLanguage; body: string; subject: string | null;
}

// Conditions (§5): fixed list, all must hold, ≤ 5.
export type AutomationConditionField =
  | 'order.total_amount' | 'order.payment_method' | 'order.channel' | 'customer.tag'
  | 'customer.delivered_orders_count' | 'customer.risk';
export type AutomationCondition =
  /** minor units ≥ 0 */
  | { field: 'order.total_amount'; op: 'gt' | 'lt'; value: number }
  | { field: 'order.payment_method'; op: 'is'; value: 'cod' | 'online' }
  /** non-empty subset of `OrderChannel` */
  | { field: 'order.channel'; op: 'in'; value: OrderChannel[] }
  /** 1–40 chars */
  | { field: 'customer.tag'; op: 'has' | 'not_has'; value: string }
  /** 2–50 */
  | { field: 'customer.delivered_orders_count'; op: 'gte'; value: number }
  /** PHASE-8-8 P88-3: evaluated with `RiskTier` (P88-4) */
  | { field: 'customer.risk'; op: 'is_not'; value: Extract<RiskTier, 'risky'> };
export type AutomationConditionOp = AutomationCondition['op'];
/** Conditions a recipe's `settings.conditions` may hold (only `thank_you` has a free list; see §11.1 C2). */
export const RECIPE_CONDITION_FIELDS: Readonly<Record<RecipeKey, readonly AutomationConditionField[]>> = {
  checkout_recovery: ['customer.risk'],
  thank_you: ['order.total_amount', 'order.payment_method', 'order.channel', 'customer.tag'],
  vip_tag: ['customer.delivered_orders_count'],
  return_flag: [],
  low_stock: [],
};
/** §5 "Order channel" chips → `OrderChannel` values (Messenger / POS hidden). */
export const AUTOMATION_ORDER_CHANNEL_CHIPS: readonly { label: string; channels: readonly OrderChannel[] }[] = [
  { label: 'Storefront', channels: ['website'] },
  { label: 'Landing pages', channels: ['landing_page'] },
  { label: 'Facebook', channels: ['facebook'] },
  { label: 'Instagram', channels: ['instagram'] },
  { label: 'Phone / manual', channels: ['phone', 'walk_in'] },
  { label: 'Other', channels: ['other'] },
];

// Settings per recipe (§3). `settings` is replaced as a whole on PATCH; unknown keys → 422.
export interface CheckoutRecoverySettings {
  /** idle minutes before a checkout counts as abandoned (15–180) */
  delay_minutes: number;
  step1: { enabled: boolean; message: AutomationMessage };
  /** wait between step 1 and step 2, "only if still no order" (6–48) */
  wait_hours: number;
  /** step 2 may carry a coupon (`{coupon}`); inactive at send time → step `skipped/coupon_inactive` */
  step2: { enabled: boolean; coupon_id: string | null; message: AutomationMessage };
  /** exit window (1–7) */
  exit_days: number;
  /** "Skip risky customers" → condition `customer.risk is_not risky` when the phone matches a customer */
  skip_risky: boolean;
}
export interface ThankYouSettings {
  /** 0 = send on delivery (0–72) */
  delay_hours: number;
  message: AutomationMessage;
  /** ≤ 5, fields from `RECIPE_CONDITION_FIELDS.thank_you` */
  conditions: AutomationCondition[];
}
export interface VipTagSettings {
  /** condition `customer.delivered_orders_count gte n` (2–50) */
  min_delivered: number;
  /** 1–40 */
  tag: string;
  /** optional message; when enabled the body must use `{coupon}` and `coupon_id` is required to enable */
  message: AutomationMessage & { enabled: boolean };
  coupon_id: string | null;
}
export interface ReturnFlagSettings { tag: string }
export type LowStockSettings = Record<string, never>;
export interface AutomationSettingsMap {
  checkout_recovery: CheckoutRecoverySettings;
  thank_you: ThankYouSettings;
  vip_tag: VipTagSettings;
  return_flag: ReturnFlagSettings;
  low_stock: LowStockSettings;
}
export type AutomationSettings = AutomationSettingsMap[RecipeKey];

/** `RecipeCard` (§9.2): the catalogue tile; `added` = the store already has this recipe. `icon` is a UI icon name. */
export interface RecipeCard {
  recipe: RecipeKey; name: string; description: string; trigger_label: string; action_label: string; icon: string;
  added: boolean;
}

/** One automation of recipe `R` (§9.2). */
export interface AutomationOf<R extends RecipeKey> {
  id: string; recipe: R; name: string; status: AutomationStatus; paused_reason: AutomationPausedReason | null;
  settings: AutomationSettingsMap[R];
  /** Figma tag texts, e.g. "Checkout left 30 min" → "Reminder SMS" */
  trigger_label: string; action_label: string;
  runs_7d: number; last_run_at: string | null; created_at: string; updated_at: string; revision: number;
}
/** Discriminated on `recipe`: `settings` narrows with it. */
export type Automation = { [R in RecipeKey]: AutomationOf<R> }[RecipeKey];

/** Step kinds in a recipe's fixed flow; `wait` never produces a step row. */
export type StepAction = 'send_message' | 'add_tag' | 'notify_team';
export type RecipeStepKind = StepAction | 'wait';
/** Editor schema summary (`AutomationDetail.recipe_schema`, §11.1 C3). */
export interface RecipeSchema {
  trigger: AutomationTrigger;
  /** "When" step copy */
  trigger_description: string;
  allowed_conditions: AutomationConditionField[];
  max_conditions: number;
  /** fixed order; `message_step` = 1|2 for `send_message` (test-message / settings key), else null */
  steps: { kind: RecipeStepKind; title: string; description: string; optional: boolean; message_step: 1 | 2 | null }[];
  merge_fields: AutomationMergeField[];
  sms_max_parts: number;
}
export interface AutomationStats7d { runs: number; completed: number; skipped: number; stopped: number; failed: number }
/** GET /automations/{id} */
export type AutomationDetail = Automation & {
  recipe_schema: RecipeSchema;
  stats_7d: AutomationStats7d;
  /** latest `automation.created|updated` audit actor; null when unknown (§11.1 C4) */
  last_edited_by: UserRef | null;
};

/** GET /automations `meta.kpis` (§9.1). Money in minor units of the store currency. */
export interface AutomationKpis {
  active: number; drafts: number; total: number;
  runs_7d: number;
  /** completed ÷ non-skipped runs in 7 days, percent, one decimal; null when there are none */
  runs_7d_succeeded_pct: number | null;
  /** automation message steps `done` this calendar month (store tz) */
  messages_sent_month: number;
  carts_recovered_30d: number;
  recovered_revenue_30d: number;
}
export interface AutomationListMeta { recipes: RecipeCard[]; kpis: AutomationKpis }

export interface CreateAutomationInput { recipe: RecipeKey }
/** PATCH: `revision` required (409 `revision_conflict`); `settings` replaces the whole object and is validated per recipe. */
export interface UpdateAutomationInput<R extends RecipeKey = RecipeKey> {
  name?: string; settings?: AutomationSettingsMap[R]; revision: number;
}

// Runs + steps (§4.2, §6)
export type RunStatus = 'running' | 'waiting' | 'completed' | 'skipped' | 'stopped' | 'failed';
export const RUN_STATUSES: readonly RunStatus[] = ['running', 'waiting', 'completed', 'skipped', 'stopped', 'failed'];
/**
 * `skipped`: `conditions_not_met` | `subject_missing` | `no_eligible_address` (first message had no eligible address);
 * `stopped`: `converted` | `window_ended` | `opted_out` | `automation_off` | `plan`; `failed`: `error`.
 */
export type RunOutcomeReason =
  | 'conditions_not_met' | 'subject_missing' | 'no_eligible_address'
  | 'converted' | 'window_ended' | 'opted_out' | 'automation_off' | 'plan'
  | 'error';
export type RunSubjectType = 'order' | 'cart' | 'return' | 'inventory';
export type StepStatus = 'sending' | 'done' | 'skipped' | 'failed' | 'unknown';
/** §6 skip reasons (`skipped`) and failure codes (`failed`). */
export type StepReason =
  | 'not_eligible' | 'no_address' | 'opted_out' | 'frequency_cap' | 'allowance' | 'coupon_inactive'
  | 'no_customer' | 'already_tagged' | 'tags_full' | 'no_recipients'
  | 'provider_error' | 'invalid_address';
/** Snapshot taken at trigger time (§4.2); keys present depend on the subject. Contact is never unmasked. */
export interface AutomationRunContext {
  order_number?: string; order_total_amount?: number;
  cart_line_count?: number; cart_total_amount?: number;
  /** first cart/order line */
  first_product_name?: string; first_product_image_url?: string | null;
  return_number?: string;
  product_name?: string; variant_name?: string | null; on_hand?: number;
  currency?: string;
}
export interface AutomationRunStepDetail {
  /** `notify_team`: number of recipients emailed */
  recipients?: number;
  /** `add_tag`: the tag */
  tag?: string;
  /** `send_message` with a coupon */
  coupon_code?: string;
  /** 1|2 for recovery message steps */
  message_step?: 1 | 2;
}
export interface AutomationRunStep {
  index: number; action: StepAction; status: StepStatus; reason: StepReason | null;
  channel: MarketingChannel | null;
  /** never the full address */
  masked_address: string | null;
  parts: number; detail: AutomationRunStepDetail | null; executed_at: string;
}
export interface AutomationRunOutcomeDetail {
  conditions: { field: string; label: string; passed: boolean; detail: string | null }[];
}
export interface AutomationRun {
  id: string;
  automation: { id: string; recipe: RecipeKey; name: string };
  trigger: AutomationTrigger; status: RunStatus; outcome_reason: RunOutcomeReason | null;
  /** Per-condition results when `outcome_reason` is `conditions_not_met` (contract §6 step 3); else null. */
  outcome_detail: AutomationRunOutcomeDetail | null;
  /** `label` e.g. "GS-1048", "Cart · 2 items" */
  subject: { type: RunSubjectType; id: string; label: string };
  /** null for runs without a person (low stock). `name` needs `customers.view` (else null, P86-18). */
  contact: { masked_address: string | null; name: string | null } | null;
  context: AutomationRunContext;
  steps: AutomationRunStep[];
  started_at: string; resume_at: string | null; finished_at: string | null;
  conversion: { order: { id: string; number: string; total_amount: number } } | null;
}
export interface AutomationRunFilters {
  automation_id?: string; recipe?: RecipeKey; status?: RunStatus[];
  /** ISO 8601 date-time */
  since?: string; cursor?: string;
}

// Dry run (P86-21) + test message (P86-22)
/** At most one id, matching the recipe's subject; none = the latest matching subject. */
export interface AutomationDryRunInput {
  order_id?: string; cart_id?: string; inventory_id?: string; return_id?: string;
}
export type DryRunWould = 'send' | 'skip' | 'tag' | 'notify';
export interface AutomationDryRun {
  /** the evaluated subject; null when the store has no matching subject (then both lists are empty) */
  subject: { type: RunSubjectType; id: string; label: string } | null;
  conditions: { label: string; passed: boolean; detail: string | null }[];
  steps: {
    index: number; action: StepAction; would: DryRunWould; reason: StepReason | null;
    rendered: { channel: MarketingChannel; subject: string | null; text: string; parts: number } | null;
  }[];
}
export interface AutomationTestMessageInput { step: 1 | 2 }
/** POST /automations/{id}/test-message → 202 */
export type AutomationTestResult = CampaignTestResult;

// Stats (recovery page, §7 / §9.1)
export type AutomationStatsDays = 14 | 30;
export interface AutomationStats {
  days: AutomationStatsDays;
  /** per message step over `days`: sent = steps `done`, recovered = conversions credited to it */
  steps: { step: number; sent: number; recovered: number; revenue_amount: number }[];
  /** `days` entries, oldest first, `YYYY-MM-DD` store tz */
  daily: { date: string; recovered: number; revenue_amount: number }[];
  /** always the last 30 days (§11.1 C6) */
  kpis: {
    /** runs created */
    carts_left_behind: number;
    /** sum of context cart totals */
    carts_left_behind_amount: number;
    recovered: number;
    /** conversions ÷ runs with ≥ 1 message done, percent, one decimal; null when none */
    recovery_rate_pct: number | null;
    revenue_amount: number;
    /** revenue ÷ recovered; null when none */
    average_recovered_amount: number | null;
    /** this calendar month */
    messages_sent_month: number;
  };
  currency: string;
}

// Storefront (§7)
/** PUT /storefront/cart/contact → 204. `phone` = valid BD mobile (normalized server-side). */
export interface CartContactInput { phone: string; name?: string | null; email?: string | null }
/** POST /storefront/carts/recover → 201 */
export interface RecoverCartInput { code: string }
export interface RecoverCartResult { cart_token: string; next: 'checkout' | 'cart' }
/** P86-16 `/r/{code}`: 10 base62 */
export const RECOVERY_CODE_PATTERN = /^[A-Za-z0-9]{10}$/;
/** §10.6 checkout notice under the phone field */
export const CHECKOUT_CONTACT_NOTICE = {
  en: "If you don't finish, we may text you a reminder. You can opt out any time.",
  bn: 'অর্ডার শেষ না করলে আমরা একটি রিমাইন্ডার SMS পাঠাতে পারি। যেকোনো সময় বন্ধ করতে পারবেন।',
} as const;

/** Audit actions written by Phase 8.6 (§4.4). */
export type AutomationAuditAction =
  | 'automation.created' | 'automation.updated' | 'automation.enabled' | 'automation.disabled'
  | 'automation.deleted' | 'automation.test_sent';
export const AUTOMATION_AUDIT_ACTIONS: readonly AutomationAuditAction[] = [
  'automation.created', 'automation.updated', 'automation.enabled', 'automation.disabled', 'automation.deleted',
  'automation.test_sent',
];

// ---------- Expenses (Phase 8.7, PHASE-8-7-CONTRACT §3–§8) ----------
/** §3: six fixed, code-defined categories (UI order). `ads` → P&L "Ad spend"; the rest → "Other expenses". */
export type ExpenseCategory = 'ads' | 'packaging' | 'salaries' | 'rent_bills' | 'courier' | 'other';
export const EXPENSE_CATEGORIES: readonly ExpenseCategory[] = ['ads', 'packaging', 'salaries', 'rent_bills', 'courier', 'other'];
/** §3 labels (UI copy; the API returns keys only). */
export const EXPENSE_CATEGORY_LABELS: Record<ExpenseCategory, { en: string; bn: string }> = {
  ads: { en: 'Ads', bn: 'বিজ্ঞাপন' },
  packaging: { en: 'Packaging', bn: 'প্যাকেজিং' },
  salaries: { en: 'Salaries', bn: 'বেতন' },
  rent_bills: { en: 'Rent & bills', bn: 'ভাড়া ও বিল' },
  courier: { en: 'Courier', bn: 'কুরিয়ার' },
  other: { en: 'Other', bn: 'অন্যান্য' },
};
/** §3 hint shown with the Courier category (QA asserts it). */
export const EXPENSE_COURIER_HINT =
  'Only charges not already on courier invoices — delivery and COD fees of delivered parcels are counted automatically.';
/** Q175: a label only, no balances. */
export type PaidFrom = 'cash' | 'bank' | 'card' | 'bkash' | 'nagad' | 'other';
export const PAID_FROM_OPTIONS: readonly PaidFrom[] = ['cash', 'bank', 'card', 'bkash', 'nagad', 'other'];
export const PAID_FROM_LABELS: Record<PaidFrom, string> = {
  cash: 'Cash', bank: 'Bank', card: 'Card', bkash: 'bKash', nagad: 'Nagad', other: 'Other',
};
/** §8.3 bounds: amount in minor units 1 … 1,000,000,000 (৳ 1 crore); note ≤ 200; `spent_on` 2020-01-01 … today (store tz). */
export const EXPENSE_AMOUNT_MAX = 1_000_000_000;
export const EXPENSE_NOTE_MAX = 200;
export const EXPENSE_MIN_DATE = '2020-01-01';
/** §5.1 receipts: sniffed server-side; WEB downscales photos whose long side > 2,560 px before upload (§10.1). */
export const EXPENSE_RECEIPT_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;
export type ExpenseReceiptMime = (typeof EXPENSE_RECEIPT_MIMES)[number];
export const EXPENSE_RECEIPT_MAX_BYTES = 5 * 1024 * 1024;
export const EXPENSE_RECEIPT_DOWNSCALE_PX = 2560;
/**
 * Receipts live in `media` with purpose `expense_receipt` (private disk). Not a library `MediaPurpose`: the generic
 * `/media` routes never accept, list or show it (§5.4).
 */
export type ExpenseReceiptPurpose = 'expense_receipt';

/** POST /stores/{store}/expenses/receipts → 201. Images are re-encoded (status `processing` → `ready`); PDFs `ready`. */
export interface ExpenseReceipt {
  id: string; mime: ExpenseReceiptMime; size_bytes: number; status: MediaStatus; created_at: string;
}
/** GET …/expenses/{expense}/receipt → signed 5-minute link; 409 `receipt_processing`, 403 `impersonation_receipt_hidden`. */
export interface ExpenseReceiptLink { url: string; mime: ExpenseReceiptMime; size_bytes: number; expires_at: string }

export interface Expense {
  id: string;
  category: ExpenseCategory;
  paid_from: PaidFrom;
  /** minor units, > 0 */
  amount: number;
  currency: string;
  /** `YYYY-MM-DD`, store-local calendar date */
  spent_on: string;
  note: string | null;
  receipt: { id: string; mime: ExpenseReceiptMime; size_bytes: number; status: MediaStatus } | null;
  /** true while the expense's recurrence is active */
  repeat_monthly: boolean;
  recurrence_id: string | null;
  /** null = generated by "Repeat every month" (or the member was removed) */
  created_by: { id: string; name: string } | null;
  created_at: string;
  updated_at: string;
}
/** POST body (first four required); PATCH = Partial. `currency` optional and must equal the store currency. */
export interface ExpenseInput {
  amount: number;
  category: ExpenseCategory;
  paid_from: PaidFrom;
  spent_on: string;
  note?: string | null;
  receipt_id?: string | null;
  repeat_monthly?: boolean;
  currency?: string;
}
export type UpdateExpenseInput = Partial<ExpenseInput>;
/** GET /expenses: `filter[month]` YYYY-MM (default current), `filter[category]` csv, cursor pages of 50. */
export interface ExpenseFilters { month?: string; category?: ExpenseCategory[]; cursor?: string }

export interface ExpenseCategoryTotal { category: ExpenseCategory; amount: number; count: number; share: number }
/** GET /expenses/summary?month= (§6.3). */
export interface ExpenseSummary {
  month: string;
  from: string;
  to: string;
  currency: string;
  total_amount: number;
  count: number;
  ads_amount: number;
  ads_share: number | null;
  by_category: ExpenseCategoryTotal[];
  /** P87-15: same day span of the previous month for the current month, full months otherwise. */
  compare: { label_month: string; total_amount: number; change_pct: number | null };
  delivered_orders_count: number;
  cost_per_order_amount: number | null;
  /** null without `reports.view` + `costs.view` or without plan `profit_reports` (P87-5). */
  profit_after_expenses_amount: number | null;
  /** newest first, ≤ 36 */
  months: string[];
}

/** Audit actions written by Phase 8.7 (§4); `expense.repeated` has actor type `system`. */
export type ExpenseAuditAction =
  | 'expense.created' | 'expense.updated' | 'expense.deleted' | 'expense.exported'
  | 'expense.recurrence_started' | 'expense.recurrence_stopped' | 'expense.repeated';
export const EXPENSE_AUDIT_ACTIONS: readonly ExpenseAuditAction[] = [
  'expense.created', 'expense.updated', 'expense.deleted', 'expense.exported', 'expense.recurrence_started',
  'expense.recurrence_stopped', 'expense.repeated',
];

// ---------- Fake-order guard (Phase 8.8a, PHASE-8-8-CONTRACT §3–§8; openapi 1.16.0) ----------
/**
 * P88-4 tier from the phone's **own-shop** record (this store's orders/shipments/returns only, never another shop or a
 * courier): total = 0 → `new`; total < `min_parcels` → `careful` if returned ≥ 1 else `good`; rate < `hold_below` →
 * `risky`; rate < `advance_below` → `careful`; else `good`. One tier everywhere (orders, customers, campaigns, automations).
 */
export type RiskTier = 'good' | 'careful' | 'risky' | 'new';
export const RISK_TIERS: readonly RiskTier[] = ['good', 'careful', 'risky', 'new'];
/** §6.5 `Customer.risk` and `OrderCustomerSummary.risk`. `rate` = whole percent delivered ÷ total (null when total 0). */
export interface CustomerRisk { tier: RiskTier; rate: number | null; delivered: number; total: number }

/** P88-2: hold flag on a `pending` order (no new order status). `checking` = placed, check not finished yet. */
export type GuardHold = 'call_first' | 'advance' | 'checking';
export const GUARD_HOLDS: readonly GuardHold[] = ['call_first', 'advance', 'checking'];
/** §4 `order_risk_checks.decision`; `skipped` = check without actions (manual / online-paid orders, guard off, no plan). */
export type GuardDecision = 'none' | 'hold' | 'advance' | 'skipped';
/** §5.4 reason codes (stored; WEB renders the text). */
export type GuardReason =
  | 'rate_below_hold' | 'rate_below_advance' | 'few_parcels' | 'new_number' | 'duplicate' | 'blocked_number'
  | 'no_gateway' | 'otp_unavailable';
export const GUARD_REASONS: readonly GuardReason[] = [
  'rate_below_hold', 'rate_below_advance', 'few_parcels', 'new_number', 'duplicate', 'blocked_number', 'no_gateway',
  'otp_unavailable',
];
/** P88-1 / P88-7: the only record source is this shop (no courier rows). */
export interface GuardRecordSource { key: 'shop'; delivered: number; total: number }
export interface GuardRecord { total: number; delivered: number; sources: GuardRecordSource[] }
/**
 * §6.5 `Order.guard` (list + detail). While `hold = 'checking'` the check hasn't run yet: `tier`, `rate`, `decision`,
 * `record` and `checked_at` are null and `reasons` is empty. After a check without actions `hold` is null and
 * `decision = 'skipped'` (badge + record only).
 */
export interface OrderGuard {
  hold: GuardHold | null;
  tier: RiskTier | null;
  rate: number | null;
  reasons: GuardReason[];
  decision: GuardDecision | null;
  record: GuardRecord | null;
  /** the advance link created by the guard (`decision = 'advance'`) */
  payment_link_id: string | null;
  checked_at: string | null;
}

/** §4 / §6.1 `GET|PATCH /stores/{store}/fraud-guard/settings`. PATCH is partial; changes apply to later checks only. */
export type GuardAdvanceExpiryMinutes = 120 | 360 | 1440 | 2880;
export type GuardDuplicateWindowHours = 6 | 12 | 24 | 48 | 72;
export interface FraudGuardSettings {
  enabled: boolean;
  hold_enabled: boolean;
  /** 1–100 (%) */
  hold_below: number;
  advance_enabled: boolean;
  /** 1–100 (%), ≥ `hold_below` */
  advance_below: number;
  advance_expiry_minutes: GuardAdvanceExpiryMinutes;
  advance_cancel_if_unpaid: boolean;
  otp_enabled: boolean;
  block_returners: boolean;
  /** 1–20 */
  block_after_returns: number;
  duplicates_enabled: boolean;
  duplicate_window_hours: GuardDuplicateWindowHours;
  daily_limit_enabled: boolean;
  /** 1–50 storefront COD orders per phone per store day */
  daily_limit: number;
  /** 1–20; below this many parcels there is no ratio verdict */
  min_parcels: number;
  updated_by: { id: string; name: string } | null;
  updated_at: string | null;
}
export type UpdateFraudGuardSettingsInput = Partial<Omit<FraudGuardSettings, 'updated_by' | 'updated_at'>>;
/** §4 defaults ("Reset to recommended") and §8.3 bounds. */
export const FRAUD_GUARD_DEFAULTS: Omit<FraudGuardSettings, 'updated_by' | 'updated_at'> = {
  enabled: true, hold_enabled: true, hold_below: 60, advance_enabled: true, advance_below: 75,
  advance_expiry_minutes: 1440, advance_cancel_if_unpaid: true, otp_enabled: true, block_returners: true,
  block_after_returns: 3, duplicates_enabled: true, duplicate_window_hours: 24, daily_limit_enabled: true, daily_limit: 3,
  min_parcels: 3,
};
export const FRAUD_GUARD_BOUNDS = {
  hold_below: { min: 1, max: 100 }, advance_below: { min: 1, max: 100 }, block_after_returns: { min: 1, max: 20 },
  daily_limit: { min: 1, max: 50 }, min_parcels: { min: 1, max: 20 },
  advance_expiry_minutes: [120, 360, 1440, 2880] as readonly GuardAdvanceExpiryMinutes[],
  duplicate_window_hours: [6, 12, 24, 48, 72] as readonly GuardDuplicateWindowHours[],
} as const;
/** §6.4 / §10.1: six built rules (courier record and VPN rules are hidden). */
export const FRAUD_GUARD_RULES_TOTAL = 6;
export const FRAUD_GUARD_NOTE_MAX = 200;

/** §8.2 blocklist entry. `phone` is null without `customers.view`; `phone_masked` always ("01712•••678"). */
export type BlockedNumberReason = 'manual' | 'repeat_returns';
export type BlockedNumberSource = 'staff' | 'auto';
export interface BlockedNumber {
  id: string;
  phone_masked: string;
  phone: string | null;
  customer: { id: string; name: string } | null;
  reason: BlockedNumberReason;
  note: string | null;
  source: BlockedNumberSource;
  /** own-shop returned parcels of this phone now ("n returns at your shop" for `repeat_returns`) */
  returned_count: number;
  /** null for `source = 'auto'` */
  created_by: { id: string; name: string; role_label: string } | null;
  created_at: string;
}
/** POST …/blocked-numbers → 201: the entry + open (not shipped, not cancelled) orders of that phone; nothing is cancelled. */
export interface BlockedNumberCreated extends BlockedNumber { open_orders_count: number }
export interface BlockNumberInput { phone: string; note?: string | null }
/** `q` = phone digits (suffix match), cursor pages of 50. */
export interface BlockedNumberFilters { q?: string; cursor?: string }

/** §6.3 `POST …/fraud-guard/check` → own-shop record of one phone (limiter `fraud-check` 30/min per user; audited). */
export interface NumberCheck {
  phone_masked: string;
  tier: RiskTier;
  rate: number | null;
  delivered: number;
  total: number;
  sources: GuardRecordSource[];
  blocked: boolean;
  /** `YYYY-MM-DD` (store tz) of the latest own-shop return, null if none */
  last_return_on: string | null;
}

/** §6.4 `GET …/fraud-guard/overview?month=YYYY-MM` (store tz; default current month). */
export interface FraudGuardOverview {
  month: string;
  rules_on: number;
  rules_total: number;
  orders_checked: number;
  stopped: { held: number; blocked: number; duplicates: number; limited: number };
  /** Σ paid guard advance links in the month (Q191 "Advance collected"), minor units */
  advance_collected_amount: number;
  currency: string;
  /** active blocklist entries now */
  blocked_count: number;
}

/** §4 `fraud_guard_events.type`. */
export type FraudGuardEventType =
  | 'held' | 'advance_asked' | 'advance_paid' | 'released' | 'duplicate' | 'blocked_checkout' | 'limit_reached'
  | 'auto_blocked' | 'otp_failed';
export const FRAUD_GUARD_EVENT_TYPES: readonly FraudGuardEventType[] = [
  'held', 'advance_asked', 'advance_paid', 'released', 'duplicate', 'blocked_checkout', 'limit_reached', 'auto_blocked',
  'otp_failed',
];
/** Decision log row (`GET …/fraud-guard/events`, cursor pages of 50, newest first). `detail` never holds a raw phone. */
export interface FraudGuardEvent {
  id: string;
  type: FraudGuardEventType;
  order: { id: string; number: string } | null;
  phone_masked: string;
  detail: Record<string, unknown>;
  created_at: string;
}
export interface FraudGuardEventFilters { type?: FraudGuardEventType[]; cursor?: string }

/** §7 storefront `POST /storefront/checkout/otp`. Same shape for blocked, known and unknown numbers (no oracle). */
export interface CheckoutOtpInput { phone: string }
export interface CheckoutOtpResponse { required: boolean; expires_at: string | null; resend_after_seconds: number }
export const CHECKOUT_OTP_LENGTH = 6;
/** §7 / §8.4 storefront checkout error codes added by 8.8a (all 422). */
export type FraudCheckoutErrorCode = 'otp_required' | 'otp_invalid' | 'cod_unavailable' | 'order_limit_reached';
/** `otp_invalid` `error.details` */
export interface OtpInvalidDetails { attempts_left: number }
/** §8.4 merchant error codes added by 8.8a (409). */
export type FraudGuardErrorCode = 'order_held' | 'order_not_held' | 'already_blocked';

/** §4 audit actions (`fraud.number_checked` meta: masked phone + tier only). */
export type FraudAuditAction =
  | 'fraud.settings_updated' | 'fraud.number_blocked' | 'fraud.number_unblocked' | 'fraud.hold_released'
  | 'fraud.number_checked';
export const FRAUD_AUDIT_ACTIONS: readonly FraudAuditAction[] = [
  'fraud.settings_updated', 'fraud.number_blocked', 'fraud.number_unblocked', 'fraud.hold_released', 'fraud.number_checked',
];

// ---------- Purchasing: suppliers + purchase orders (Phase 8.8b, PHASE-8-8B-CONTRACT §3–§8; openapi 1.17.0) ----------
/**
 * Money on purchasing resources is integer minor units in the store currency. Every money/cost field is `null` for an
 * actor without `purchasing.manage` (an `inventory.adjust`-only receiver, P88B-11); quantities are always present.
 */
export type PurchaseOrderStatus = 'draft' | 'ordered' | 'partially_received' | 'received' | 'closed' | 'cancelled';
export const PURCHASE_ORDER_STATUSES: readonly PurchaseOrderStatus[] = [
  'draft', 'ordered', 'partially_received', 'received', 'closed', 'cancelled',
];
/** "Open" = still expected: counts as incoming stock and in "On the way". */
export const OPEN_PURCHASE_ORDER_STATUSES: readonly PurchaseOrderStatus[] = ['ordered', 'partially_received'];
/** P88B-8 from payments linked to the PO vs its total (advances before receipt show progress). */
export type PurchasePaymentStatus = 'unpaid' | 'partially_paid' | 'paid' | 'overpaid';
export const PURCHASE_PAYMENT_STATUSES: readonly PurchasePaymentStatus[] = ['unpaid', 'partially_paid', 'paid', 'overpaid'];
export type SupplierPaymentMethod = 'cash' | 'bkash' | 'nagad' | 'bank' | 'card' | 'other';
export const SUPPLIER_PAYMENT_METHODS: readonly SupplierPaymentMethod[] = ['cash', 'bkash', 'nagad', 'bank', 'card', 'other'];
export const SUPPLIER_PAYMENT_METHOD_LABELS: Record<SupplierPaymentMethod, string> = {
  cash: 'Cash', bkash: 'bKash', nagad: 'Nagad', bank: 'Bank', card: 'Card', other: 'Other',
};
/** P88B-14 "Send to supplier" channel (`sent_via`). Email is hidden in 8.8b. */
export type PurchaseOrderSentVia = 'whatsapp' | 'pdf' | 'manual';

/** §3 / §8.3 bounds (QA and WEB Zod mirror these). */
export const SUPPLIER_NAME_MAX = 120;
export const SUPPLIER_CITY_MAX = 80;
export const SUPPLIER_SUPPLIES_MAX = 200;
export const SUPPLIER_ACCOUNT_MAX = 60;
export const SUPPLIER_NOTES_MAX = 500;
export const SUPPLIER_TERMS_DAYS_MAX = 180;
export const SUPPLIER_LEAD_TIME_DAYS_MAX = 180;
export const PURCHASE_ORDER_NOTES_MAX = 1000;
export const PURCHASE_ORDER_LINES_MAX = 200;
export const PURCHASE_LINE_QUANTITY_MAX = 100_000;
export const PURCHASE_UNIT_COST_MAX = 1_000_000_000;
export const SUPPLIER_PAYMENT_AMOUNT_MAX = 10_000_000_000;
export const SUPPLIER_PAYMENT_NOTE_MAX = 200;
export const SUPPLIER_PAYMENT_REFERENCE_MAX = 60;
export const PURCHASE_RECEIPT_NOTE_MAX = 500;
export const SUPPLIER_INVOICE_REF_MAX = 60;
export const PURCHASING_MIN_DATE = '2020-01-01';
/** Supplier invoice uploads (`POST …/purchasing/invoices`): same rules as expense receipts (P87, S176). */
export const PURCHASE_INVOICE_MIMES = EXPENSE_RECEIPT_MIMES;
export const PURCHASE_INVOICE_MAX_BYTES = EXPENSE_RECEIPT_MAX_BYTES;
/** Private media purpose; never a library `MediaPurpose` (never accepted, listed or shown by `/media`). */
export type PurchaseInvoicePurpose = 'purchase_invoice';

// ----- Suppliers (§4, §6.1) -----
/** List row (`GET …/suppliers`). Derived numbers are computed per request (§4). */
export interface Supplier {
  id: string;
  name: string;
  contact_name: string | null;
  /** normalised "8801XXXXXXXXX" */
  phone: string | null;
  city: string | null;
  /** "What they supply" */
  supplies: string | null;
  payment_terms_days: number | null;
  advance_percent: number | null;
  lead_time_days: number | null;
  pays_by_method: SupplierPaymentMethod | null;
  pays_by_account: string | null;
  notes: string | null;
  archived_at: string | null;
  /** distinct products of the variants on its POs */
  products_count: number;
  /** POs `ordered` + `partially_received` */
  open_pos_count: number;
  /** non-draft, non-cancelled POs */
  past_orders_count: number;
  currency: string;
  /** Q209: Σ received value of non-cancelled POs − Σ payments; negative = credit (advance). */
  owed_amount: number;
  /** Σ balance of overdue POs (P88B-9); 0 when none. */
  overdue_amount: number;
  /** earliest `due_on` among overdue POs (`YYYY-MM-DD`) */
  overdue_since: string | null;
  /** last PO creation date (store tz, `YYYY-MM-DD`) */
  last_order_on: string | null;
  /** any PO created or receipt recorded this calendar month (store tz) */
  active_this_month: boolean;
  created_by: UserRef | null;
  created_at: string;
  updated_at: string;
}
/** `GET …/suppliers/{supplier}`: + the last 5 POs (newest first) with delivery and payment status. */
export interface SupplierDetail extends Supplier { recent_purchase_orders: PurchaseOrder[] }
export interface SupplierInput {
  name: string;
  contact_name?: string | null;
  /** BD mobile (`PhoneRule::bdMobile`), stored normalised */
  phone?: string | null;
  city?: string | null;
  supplies?: string | null;
  payment_terms_days?: number | null;
  advance_percent?: number | null;
  lead_time_days?: number | null;
  pays_by_method?: SupplierPaymentMethod | null;
  pays_by_account?: string | null;
  notes?: string | null;
}
export type UpdateSupplierInput = Partial<SupplierInput>;
export type SupplierSort = 'name' | '-owed_amount' | '-last_order_on';
/** `q` matches name, phone or city; `archived` false (default) = active only; 50 per page; default sort `name`. */
export interface SupplierListFilters { q?: string; archived?: boolean; sort?: SupplierSort; page?: number; per_page?: number }
export interface SupplierListMeta extends PaginationMeta { counts: { active: number; archived: number } }
/** `GET …/suppliers/summary` (§6.1). "Bought this month" = received value by receipt date (store tz); no comparison (Q211). */
export interface SupplierSummary {
  currency: string;
  suppliers_count: number;
  active_this_month: number;
  owed_amount: number;
  owed_suppliers_count: number;
  overdue_count: number;
  pos_on_the_way: number;
  arriving_this_week: number;
  bought_this_month_amount: number;
}

// ----- Purchase orders (§5) -----
export interface PurchaseOrderSupplierRef { id: string; name: string; phone: string | null; city: string | null }
/** Up to 2 thumbnails for the list "items" cell. */
export interface PurchaseOrderPreviewItem { product_name: string; image: MediaRef | null }
/** List item (`GET …/purchase-orders`). */
export interface PurchaseOrder {
  id: string;
  /** "PO-0012" (per-store sequence, P88B-3) */
  number: string;
  status: PurchaseOrderStatus;
  /** null for adjust-only actors */
  payment_status: PurchasePaymentStatus | null;
  supplier: PurchaseOrderSupplierRef;
  /** Phase 8.8c (P88C-8) "Receive at": where receipts stock (default location unless chosen; locked once received). */
  location: LocationRef;
  lines_count: number;
  preview_items: PurchaseOrderPreviewItem[];
  units_ordered: number;
  units_received: number;
  units_damaged: number;
  /** Σ left (ordered − received − damaged); 0 once received/closed/cancelled */
  units_left: number;
  /** `YYYY-MM-DD` */
  expected_on: string | null;
  /** expected_on < today (store tz) and status `ordered` / `partially_received` */
  is_late: boolean;
  days_late: number | null;
  ordered_at: string | null;
  sent_at: string | null;
  sent_via: PurchaseOrderSentVia | null;
  closed_at: string | null;
  cancelled_at: string | null;
  /** P88B-9: first receipt date + supplier terms (null terms → due on receipt) */
  due_on: string | null;
  is_overdue: boolean;
  currency: string;
  subtotal_amount: number | null;
  shipping_amount: number | null;
  discount_amount: number | null;
  total_amount: number | null;
  received_value_amount: number | null;
  paid_amount: number | null;
  /** received value − paid (negative = advance/credit) */
  balance_amount: number | null;
  revision: number;
  created_by: UserRef | null;
  created_at: string;
  updated_at: string;
}
export interface PurchaseOrderLine {
  id: string;
  variant_id: string;
  product: { id: string; name: string; image: MediaRef | null };
  variant_title: string;
  option_values: string[];
  sku: string | null;
  unit_cost_amount: number | null;
  quantity_ordered: number;
  quantity_received: number;
  quantity_damaged: number;
  /** ordered − received − damaged (Q213), never negative */
  quantity_left: number;
  /** unit cost × ordered */
  line_total_amount: number | null;
  /** current landed unit cost from the PO's present transport/discount (§5.4); what the next receipt would use */
  landed_unit_cost_amount: number | null;
  /** current on hand of the variant ("IN STOCK") */
  in_stock: number;
  /** "Last bought at": last PO unit cost for the variant from any supplier (excluding this PO) */
  last_bought_unit_cost_amount: number | null;
  position: number;
}
export interface PurchaseReceiptLine {
  item_id: string;
  variant_id: string;
  quantity_received: number;
  quantity_damaged: number;
  landed_unit_cost_amount: number | null;
  cost_before_amount: number | null;
  cost_after_amount: number | null;
  on_hand_before: number;
}
/** Attached supplier invoice. `url` = signed 5-minute link (null while processing or in an impersonation session). */
export interface PurchaseInvoiceAttachment {
  id: string; mime: ExpenseReceiptMime; size_bytes: number; status: MediaStatus; url: string | null;
}
export interface PurchaseReceipt {
  id: string;
  received_at: string;
  received_by: UserRef | null;
  /** Phase 8.8c: the location this receipt stocked (the PO's location at the time). */
  location: LocationRef;
  supplier_invoice_ref: string | null;
  invoice: PurchaseInvoiceAttachment | null;
  note: string | null;
  units_received: number;
  units_damaged: number;
  /** Σ received × landed unit cost (damaged excluded) */
  value_amount: number | null;
  lines: PurchaseReceiptLine[];
}
export interface SupplierPayment {
  id: string;
  supplier: { id: string; name: string };
  purchase_order: { id: string; number: string } | null;
  amount: number;
  currency: string;
  method: SupplierPaymentMethod;
  /** `YYYY-MM-DD` */
  paid_on: string;
  reference: string | null;
  note: string | null;
  created_by: UserRef | null;
  created_at: string;
}
/** History rows on the PO detail (no "Approved by", P88B-7). */
export type PurchaseOrderEventType =
  | 'created' | 'updated' | 'sent' | 'marked_ordered' | 'received' | 'quick_received' | 'payment_recorded'
  | 'payment_deleted' | 'closed' | 'cancelled';
export interface PurchaseOrderEvent {
  type: PurchaseOrderEventType;
  actor: UserRef | null;
  created_at: string;
  sent_via: PurchaseOrderSentVia | null;
  /** receipts: units received / damaged */
  units: number | null;
  damaged: number | null;
  /** payments (null for adjust-only actors) */
  amount: number | null;
}
/** Supplier block on the PO detail and New PO card. */
export interface PurchaseOrderSupplier extends PurchaseOrderSupplierRef {
  contact_name: string | null;
  lead_time_days: number | null;
  payment_terms_days: number | null;
  advance_percent: number | null;
  pays_by_method: SupplierPaymentMethod | null;
  pays_by_account: string | null;
  past_orders_count: number;
  archived_at: string | null;
  /** null for adjust-only actors */
  owed_amount: number | null;
}
/** `GET …/purchase-orders/{po}`; also the 201 body of create, quick and receipts and the 200 body of PATCH/transitions. */
export interface PurchaseOrderDetail extends Omit<PurchaseOrder, 'supplier'> {
  supplier: PurchaseOrderSupplier;
  notes: string | null;
  lines: PurchaseOrderLine[];
  /** newest first */
  receipts: PurchaseReceipt[];
  /** empty for adjust-only actors; newest first */
  payments: SupplierPayment[];
  /** oldest first */
  events: PurchaseOrderEvent[];
}
export type PurchaseOrderStatusCounts = Record<PurchaseOrderStatus | 'all', number>;
export interface PurchaseOrderListMeta extends PaginationMeta { counts: PurchaseOrderStatusCounts }
/** `filter[status]` csv, `filter[supplier_id]`, `q` (PO number or supplier name); newest first; 25 per page. */
export interface PurchaseOrderListFilters {
  status?: PurchaseOrderStatus[]; supplier_id?: string; q?: string; page?: number; per_page?: number;
}
/** `GET …/purchase-orders/summary` (§6.2). */
export interface PurchaseOrderSummary {
  currency: string;
  open_count: number;
  open_total_amount: number;
  units_coming: number;
  suppliers_coming: number;
  owed_amount: number;
  /** POs with `due_on` in the next 7 days and a balance > 0 */
  payments_due_this_week: number;
  late_count: number;
  /** the most overdue late PO */
  first_late: { id: string; number: string; days_late: number } | null;
}

// ----- Inputs -----
export interface PurchaseOrderLineInput {
  variant_id: string;
  /** omitted on create → last unit cost from this supplier, else the variant's `cost_amount`, else 0 (§5.1) */
  unit_cost_amount?: number;
  quantity: number;
}
/** POST …/purchase-orders → 201 draft. Totals are always recomputed server-side; currency is the store's. */
export interface CreatePurchaseOrderInput {
  supplier_id: string;
  lines: PurchaseOrderLineInput[];
  /** Phase 8.8c "Receive at": omitted = default location; must be active; changing it after a receipt → 422 `location_locked`. */
  location_id?: string;
  expected_on?: string | null;
  shipping_amount?: number;
  discount_amount?: number;
  notes?: string | null;
}
/**
 * PATCH (`draft` / `ordered` only). `lines` replaces the whole set, matched by `variant_id`; a line with received or
 * damaged units can't be removed or drop below received + damaged (422). `supplier_id` only while `draft`.
 */
export interface UpdatePurchaseOrderInput extends Partial<CreatePurchaseOrderInput> { revision: number }
/** Transitions accept an optional `revision` (checked when sent → 409 `revision_conflict`). */
export interface PurchaseOrderTransitionInput { revision?: number }
export interface SendPurchaseOrderInput extends PurchaseOrderTransitionInput { sent_via: PurchaseOrderSentVia }
export interface ReceiveLineInput { item_id: string; received: number; damaged: number }
/** POST …/{po}/receipts (Idempotency-Key). Lines omitted or 0/0 are untouched; at least one quantity > 0. */
export interface ReceivePurchaseOrderInput {
  lines: ReceiveLineInput[];
  supplier_invoice_ref?: string | null;
  invoice_media_id?: string | null;
  note?: string | null;
}
export interface SupplierPaymentInput {
  amount: number;
  method: SupplierPaymentMethod;
  paid_on: string;
  /** the PO must belong to this supplier (422) */
  purchase_order_id?: string | null;
  reference?: string | null;
  note?: string | null;
  /** optional; must equal the store currency */
  currency?: string;
}
/** `quantity` = pieces delivered (ordered = quantity); `damaged` ≤ quantity; received = quantity − damaged. */
export interface QuickPurchaseLineInput { variant_id: string; unit_cost_amount: number; quantity: number; damaged?: number }
/** POST …/purchase-orders/quick (Idempotency-Key) → 201 `PurchaseOrderDetail` with status `received` (P88B-13). */
export interface QuickPurchaseInput {
  supplier_id: string;
  lines: QuickPurchaseLineInput[];
  /** Phase 8.8c: omitted = default location. */
  location_id?: string;
  shipping_amount?: number;
  discount_amount?: number;
  payment?: Omit<SupplierPaymentInput, 'purchase_order_id'> | null;
  supplier_invoice_ref?: string | null;
  invoice_media_id?: string | null;
  notes?: string | null;
}
/** POST …/purchasing/invoices → 201. Images re-encoded (`processing` → `ready`); PDFs `ready`. */
export interface PurchaseInvoice { id: string; mime: ExpenseReceiptMime; size_bytes: number; status: MediaStatus; created_at: string }

// ----- Reorder suggestions (§7) -----
export interface ReorderSuggestionItem {
  variant_id: string;
  product: { id: string; name: string; image: MediaRef | null };
  variant_title: string;
  sku: string | null;
  /** on_hand − committed */
  available: number;
  incoming: number;
  /** units shipped in the last 30 days */
  sold_30d: number;
  /** floor((available + incoming) ÷ daily); ≤ 0 → "Out of stock" */
  days_left: number;
  suggested_quantity: number;
  /** last PO unit cost for the variant from its last supplier; null when never bought */
  last_unit_cost_amount: number | null;
}
/** One group per last supplier (`supplier` null = "No supplier yet"); items sorted by `days_left`; ≤ 50 items in all. */
export interface ReorderSuggestionGroup {
  supplier: { id: string; name: string; lead_time_days: number | null } | null;
  items: ReorderSuggestionItem[];
}

/** §8.4 error codes added by 8.8b (`invalid_state_transition`, `revision_conflict`, `feature_not_in_plan` already exist). */
export type PurchasingErrorCode = 'over_receive' | 'variant_not_tracked' | 'supplier_in_use';

/** P88B-18 audit actions. */
export type PurchasingAuditAction =
  | 'purchasing.supplier_created' | 'purchasing.supplier_updated' | 'purchasing.supplier_archived'
  | 'purchasing.supplier_unarchived' | 'purchasing.supplier_deleted'
  | 'purchasing.purchase_order_created' | 'purchasing.purchase_order_updated' | 'purchasing.purchase_order_sent'
  | 'purchasing.purchase_order_marked_ordered' | 'purchasing.purchase_order_closed' | 'purchasing.purchase_order_cancelled'
  | 'purchasing.purchase_order_deleted' | 'purchasing.receipt_recorded' | 'purchasing.quick_received'
  | 'purchasing.payment_recorded' | 'purchasing.payment_deleted' | 'purchasing.suppliers_imported';
export const PURCHASING_AUDIT_ACTIONS: readonly PurchasingAuditAction[] = [
  'purchasing.supplier_created', 'purchasing.supplier_updated', 'purchasing.supplier_archived',
  'purchasing.supplier_unarchived', 'purchasing.supplier_deleted', 'purchasing.purchase_order_created',
  'purchasing.purchase_order_updated', 'purchasing.purchase_order_sent', 'purchasing.purchase_order_marked_ordered',
  'purchasing.purchase_order_closed', 'purchasing.purchase_order_cancelled', 'purchasing.purchase_order_deleted',
  'purchasing.receipt_recorded', 'purchasing.quick_received', 'purchasing.payment_recorded', 'purchasing.payment_deleted',
  'purchasing.suppliers_imported',
];

// ---------- Stock transfers + stock counts (Phase 8.8c part B, PHASE-8-8C-CONTRACT §3.2, §7–§9; openapi 1.19.0) ----------
/**
 * Compact variant reference on transfer and count lines (same fields as `PurchaseOrderLine`'s product/variant block).
 * `barcode` lets the count screen show what a scan matched.
 */
export interface StockVariantRef {
  /** variant id */
  id: string;
  product: { id: string; name: string; image: MediaRef | null };
  /** "Default" for single-variant products */
  title: string;
  option_values: string[];
  sku: string | null;
  barcode: string | null;
}

// ----- Transfers (§7, P88C-9 / P88C-10) -----
export type StockTransferStatus = 'draft' | 'in_transit' | 'received' | 'cancelled';
export const STOCK_TRANSFER_STATUSES: readonly StockTransferStatus[] = ['draft', 'in_transit', 'received', 'cancelled'];
/** "Open" = blocks archiving either location (P88C-17 reason `open_transfers`). */
export const OPEN_STOCK_TRANSFER_STATUSES: readonly StockTransferStatus[] = ['draft', 'in_transit'];
/** Pill text; a received transfer with `units_short > 0` shows "Received · n short" (danger). */
export const STOCK_TRANSFER_STATUS_LABELS: Record<StockTransferStatus, string> = {
  draft: 'Draft', in_transit: 'In transit', received: 'Received', cancelled: 'Cancelled',
};
/** §3.2 bounds (WEB Zod mirrors these). */
export const STOCK_TRANSFER_NOTE_MAX = 500;
export const STOCK_TRANSFER_LINES_MAX = 200;
export const STOCK_TRANSFER_QUANTITY_MAX = 100_000;

/** List item (`GET …/stock-transfers`); newest first. */
export interface StockTransfer {
  id: string;
  /** "TR-021" (per-store sequence, 3-digit padded) */
  number: string;
  status: StockTransferStatus;
  from_location: LocationRef;
  to_location: LocationRef;
  note: string | null;
  items_count: number;
  /** Σ line quantity (what leaves the source on send) */
  units_sent: number;
  /** Σ received; null until the transfer is received */
  units_received: number | null;
  /** Σ (quantity − received) written off at receive; 0 otherwise */
  units_short: number;
  created_by: UserRef | null;
  sent_at: string | null;
  received_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
}
export interface StockTransferLine {
  id: string;
  variant: StockVariantRef;
  quantity: number;
  /** null until received */
  quantity_received: number | null;
  /** current numbers of the variant at the **source** location (panel: "{From} stock a → b") */
  source_on_hand: number;
  /** on_hand − committed at the source */
  source_available: number;
  /** source row threshold (null = store default / none); the panel turns "a → b" red when b is at or below it */
  source_low_stock_threshold: number | null;
  position: number;
}
export type StockTransferEventType = 'created' | 'sent' | 'received' | 'cancelled';
export interface StockTransferEvent { type: StockTransferEventType; actor: UserRef | null; created_at: string }
/** `GET …/stock-transfers/{transfer}`; also the body of create (201), PATCH, send, receive and cancel. */
export interface StockTransferDetail extends StockTransfer {
  lines: StockTransferLine[];
  /** oldest first */
  events: StockTransferEvent[];
}
export type StockTransferStatusCounts = Record<StockTransferStatus | 'all', number>;
export interface StockTransferListMeta extends PaginationMeta { counts: StockTransferStatusCounts }
/** `filter[status]` csv, `filter[location_id]` (from **or** to), `q` (number); 25 per page. */
export interface StockTransferListFilters {
  status?: StockTransferStatus[]; location_id?: string; q?: string; page?: number; per_page?: number;
}
/** `GET …/stock-transfers/summary` (KPI tiles). "This month" = store timezone calendar month. */
export interface StockTransferSummary {
  drafts_count: number;
  in_transit_count: number;
  in_transit_units: number;
  last_sent_at: string | null;
  received_this_month_count: number;
  received_this_month_units: number;
  /** non-archived locations */
  locations: { count: number; names: string[] };
}
export interface StockTransferLineInput { variant_id: string; quantity: number }
/**
 * POST …/stock-transfers → 201 draft (plan `multi_warehouse`). `send: true` = create and send in one call (send rules
 * P88C-10 apply; pass an `Idempotency-Key`). Tracked variants only; one line per variant; 1–200 lines.
 */
export interface CreateStockTransferInput {
  from_location_id: string;
  to_location_id: string;
  note?: string | null;
  lines: StockTransferLineInput[];
  send?: boolean;
}
/** PATCH (`draft` only; plan `multi_warehouse`). `lines` replaces the whole set. Stale `revision` → 409 `revision_conflict`. */
export interface UpdateStockTransferInput extends Partial<Omit<CreateStockTransferInput, 'send'>> { revision: number }
/** send / cancel body: optional `revision` (checked when sent). */
export interface StockTransferTransitionInput { revision?: number }
export interface ReceiveStockTransferLineInput { item_id: string; received: number }
/**
 * POST …/{transfer}/receive (`in_transit` only; Idempotency-Key). One entry per line, 0 ≤ received ≤ quantity; the rest
 * is recorded as short (written off). "Receive all" = client shortcut (`received = quantity` for every line).
 */
export interface ReceiveStockTransferInput extends StockTransferTransitionInput { lines: ReceiveStockTransferLineInput[] }

/** `error.details` of 422 `insufficient_stock` on send (P88C-10): every line over the source's available. */
export interface InsufficientStockDetails { lines: { variant_id: string; requested: number; available: number }[] }
/** §9 error codes used by transfers (all pre-existing codes). */
export type StockTransferErrorCode =
  | 'insufficient_stock' | 'invalid_state_transition' | 'revision_conflict' | 'feature_not_in_plan' | 'location_archived';
/** P88C-18 audit actions (transfers). */
export type StockTransferAuditAction =
  | 'stock_transfer.created' | 'stock_transfer.updated' | 'stock_transfer.sent' | 'stock_transfer.received'
  | 'stock_transfer.cancelled' | 'stock_transfer.deleted';
export const STOCK_TRANSFER_AUDIT_ACTIONS: readonly StockTransferAuditAction[] = [
  'stock_transfer.created', 'stock_transfer.updated', 'stock_transfer.sent', 'stock_transfer.received',
  'stock_transfer.cancelled', 'stock_transfer.deleted',
];

// ----- Stock counts (§8, P88C-11 / P88C-12) -----
export type StockCountStatus = 'in_progress' | 'completed' | 'cancelled';
export const STOCK_COUNT_STATUSES: readonly StockCountStatus[] = ['in_progress', 'completed', 'cancelled'];
export const STOCK_COUNT_STATUS_LABELS: Record<StockCountStatus, string> = {
  in_progress: 'In progress', completed: 'Completed', cancelled: 'Cancelled',
};
/** Line filter chips: Not counted / Differences / Matched (All = omitted). */
export type StockCountLineState = 'not_counted' | 'differences' | 'matched';
export const STOCK_COUNT_LINE_STATES: readonly StockCountLineState[] = ['not_counted', 'differences', 'matched'];
/** §3.2 / §8 bounds (WEB Zod mirrors these). */
export const STOCK_COUNT_NAME_MAX = 80;
export const STOCK_COUNT_LINES_MAX = 5_000;
export const STOCK_COUNT_COUNTED_MAX = 1_000_000;
export const STOCK_COUNT_CODE_MAX = 64;
export const STOCK_COUNT_LINES_PER_PAGE = 100;

/** List item (`GET …/stock-counts`, latest first) and the header of the detail. */
export interface StockCount {
  id: string;
  /** default "Count {d M} · {location}" */
  name: string;
  location: LocationRef;
  category: { id: string; name: string } | null;
  status: StockCountStatus;
  lines_count: number;
  /** progress = counted_count / lines_count */
  counted_count: number;
  currency: string;
  /** Σ value of differences (negative = stock loss); null without `costs.view` */
  net_value_amount: number | null;
  /** the "Set uncounted items to 0" choice; null until finished */
  zero_uncounted: boolean | null;
  started_by: UserRef | null;
  started_at: string;
  finished_by: UserRef | null;
  finished_at: string | null;
  cancelled_at: string | null;
  revision: number;
}
/**
 * "If you finish now" (P88C-12). Units are from counted lines (difference = counted − expected); every `*_amount` is
 * `difference × variant cost_amount` and null without `costs.view`. `net_value_amount` = extra − short value.
 */
export interface StockCountSummary {
  short_units: number;
  short_value_amount: number | null;
  extra_units: number;
  extra_value_amount: number | null;
  not_counted: number;
  matched: number;
  differences: number;
  net_value_amount: number | null;
}
/** `GET …/stock-counts/{count}`; also the body of start (201), finish and cancel. Lines come from `…/lines`. */
export interface StockCountDetail extends StockCount { summary: StockCountSummary }
export interface StockCountLine {
  id: string;
  variant: StockVariantRef;
  /** null = not counted yet */
  counted: number | null;
  /** location on_hand stored when the line was (last) counted; null while not counted */
  expected: number | null;
  /** counted − expected; null while not counted */
  difference: number | null;
  /** current on hand at the count's location (EXPECTED column for lines not counted yet) */
  on_hand: number;
  /** difference × cost; null while not counted or without `costs.view` */
  value_amount: number | null;
  counted_at: string | null;
  counted_by: UserRef | null;
  /** delta applied at finish (null before finish, or when nothing was applied) */
  applied_delta: number | null;
}
export type StockCountLineStateCounts = Record<StockCountLineState | 'all', number>;
export interface StockCountLineListMeta extends PaginationMeta { counts: StockCountLineStateCounts }
/** `GET …/stock-counts/{count}/lines`: `filter[state]`, `q` (product name, SKU or barcode); 100 per page. */
export interface StockCountLineFilters { state?: StockCountLineState; q?: string; page?: number; per_page?: number }
export type StockCountStatusCounts = Record<StockCountStatus | 'all', number>;
export interface StockCountListMeta extends PaginationMeta { counts: StockCountStatusCounts }
/** `filter[status]` csv, `filter[location_id]`; latest first; 25 per page. */
export interface StockCountListFilters {
  status?: StockCountStatus[]; location_id?: string; page?: number; per_page?: number;
}
/** POST …/stock-counts → 201. No plan gate. 409 `count_in_progress`; 422 `count_too_large` (> 5,000 lines). */
export interface StartStockCountInput { location_id: string; name?: string | null; category_id?: string | null }
/** POST …/{count}/scan: SKU then barcode, case-insensitive, within the count; +1. Unknown → 404 `count_line_not_found`. */
export interface ScanStockCountInput { code: string }
/**
 * PUT …/{count}/lines/{line}: `counted` 0–1,000,000, `null` = un-count. `revision` = the count's revision (optional;
 * stale → 409 `revision_conflict`). Every scan/set bumps the count's revision.
 */
export interface SetStockCountLineInput { counted: number | null; revision?: number }
/** Body of scan and set-line: the changed line, the fresh summary and the count header (progress, revision). */
export interface StockCountLineResult { line: StockCountLine; summary: StockCountSummary; count: StockCount }
/** POST …/{count}/finish (Idempotency-Key) → `completed`; uncounted lines keep stock unless `zero_uncounted`. */
export interface FinishStockCountInput { zero_uncounted: boolean; revision?: number }
/** POST …/{count}/cancel → `cancelled`; no stock change. */
export interface StockCountTransitionInput { revision?: number }

/** `error.details` of 409 `count_in_progress`: the location's open count. */
export interface CountInProgressDetails { count_id: string }
/** `error.details` of 422 `count_too_large`. */
export interface CountTooLargeDetails { lines: number; max: number }
/** `error.details` of 404 `count_line_not_found`: the code as sent. */
export interface CountLineNotFoundDetails { code: string }
/** §9 error codes added by 8.8c part B (+ existing `invalid_state_transition`, `revision_conflict`). */
export type StockCountErrorCode =
  | 'count_in_progress' | 'count_too_large' | 'count_line_not_found' | 'invalid_state_transition' | 'revision_conflict'
  | 'location_archived';
/** P88C-18 audit actions (counts). */
export type StockCountAuditAction = 'stock_count.started' | 'stock_count.finished' | 'stock_count.cancelled';
export const STOCK_COUNT_AUDIT_ACTIONS: readonly StockCountAuditAction[] = [
  'stock_count.started', 'stock_count.finished', 'stock_count.cancelled',
];

// ---------- POS: registers, cash sessions, till sales, held sales, returns (Phase 8.8d, PHASE-8-8D-CONTRACT §3–§10; openapi 1.21.0) ----------
/**
 * A till sale is an order (`created_via = 'pos'`, `channel = 'walk_in'`, `payment_method = 'pos'`) created delivered +
 * paid (ADR 0025). Money: integer minor units of `currency`. Denominations are minor units too (`100000` = ৳ 1,000).
 */

// ----- Registers (§4, P88D-4) -----
/** §3.1 / P88D-4 bounds (WEB Zod mirrors these). */
export const POS_REGISTER_NAME_MAX = 40;
export const POS_REGISTERS_MAX = 10;
export interface PosSessionRef { id: string; opened_at: string; opened_by: UserRef }
/** Figma "Last session" card: the register's latest closed session. */
export interface PosLastSession {
  id: string; closed_at: string; sales_amount: number; receipts_count: number; counted_cash_amount: number;
  variance_amount: number; banked_amount: number; left_in_drawer_amount: number;
}
export interface PosRegister {
  id: string; name: string;
  location: { id: string; name: string; type: LocationType };
  position: number; archived_at: string | null;
  open_session: PosSessionRef | null;
  last_session: PosLastSession | null;
}
/** POST requires `name` and `location_id` (`settings.manage`, plan `pos`); PATCH any subset. */
export interface PosRegisterInput { name?: string; location_id?: string; position?: number }
export interface PosRegisterListFilters { archived?: boolean }

// ----- Sessions (§4, P88D-5, P88D-15) -----
export type PosSessionStatus = 'open' | 'closed';
/** Keys: denominations in minor units as strings; values: counts 0–10,000. */
export type PosDenominationCounts = Record<string, number>;
/** P88D-15: BDT list (minor units) on both open and close; non-BDT stores enter one amount. */
export const POS_BDT_DENOMINATIONS: readonly number[] = [100000, 50000, 20000, 10000, 5000, 2000, 1000, 500, 200, 100];
/** Notes vs coins for the "Note" / "Coin" tag (BDT: ৳ 5 and below are coins). */
export const POS_BDT_COIN_MAX = 500;
export const POS_DENOMINATION_COUNT_MAX = 10_000;
export interface PosSessionTotals {
  /** Expected = opening + cash charges − cash refunds of this session (server-computed). */
  cash_in_drawer_amount: number;
  cash_sales_amount: number; cash_refunds_amount: number; sales_amount: number; receipts_count: number;
  by_method: { method: PosPaymentMethod; amount: number; count: number }[];
  returns_count: number; returns_amount: number; discounts_amount: number;
  /** Held sales of the register while the session is open (0 when closed). */
  held_sales_count: number;
}
export interface PosSession {
  id: string;
  register: { id: string; name: string; location: { id: string; name: string } };
  status: PosSessionStatus; currency: string;
  opened_at: string; opened_by: UserRef; opening_cash_amount: number; opening_counts: PosDenominationCounts | null;
  closed_at: string | null; closed_by: UserRef | null;
  counted_cash_amount: number | null; closing_counts: PosDenominationCounts | null;
  expected_cash_amount: number | null;
  /** counted − expected (negative = short) */
  variance_amount: number | null;
  left_in_drawer_amount: number | null; banked_amount: number | null; close_note: string | null;
  /** Variance allowed without a note (default 5000 = ৳ 50). */
  tolerance_amount: number;
  /** Left in drawer at the register's previous close (open hint "Matches last closing"). */
  last_closing_left_amount: number | null;
  totals: PosSessionTotals;
  revision: number;
}
/** POST …/pos/registers/{register}/open (Idempotency-Key). Exactly one of `counts` / `opening_cash_amount` (counts win). */
export interface OpenPosSessionInput { counts?: PosDenominationCounts; opening_cash_amount?: number; note?: string | null }
/** POST …/pos/sessions/{session}/close (Idempotency-Key). `left_in_drawer_amount` ≤ counted; note required over tolerance. */
export interface ClosePosSessionInput {
  counts?: PosDenominationCounts; counted_cash_amount?: number; left_in_drawer_amount: number;
  note?: string | null; revision: number;
}
export const POS_CLOSE_NOTE_MAX = 300;

// ----- Catalog, lookup, quote (§5.1, §5.3) -----
export interface PosCatalogVariant {
  id: string;
  /** Option values joined, e.g. "Red · M" */
  title: string;
  options: { name: string; value: string }[];
  sku: string | null; barcode: string | null; price_amount: number; compare_at_amount: number | null;
  /** on_hand − committed at the register location; null = stock not tracked */
  available: number | null;
}
export interface PosCatalogItem {
  product_id: string; name: string; image_url: string | null; currency: string; variants: PosCatalogVariant[];
}
export interface PosCatalogParams { register_id: string; q?: string; category_id?: string; cursor?: string }
export interface PosLookupParams { register_id: string; code: string }
export interface PosLineInput { variant_id: string; quantity: number }
export const POS_LINES_MAX = 50;
export const POS_LINE_QUANTITY_MAX = 999;
export interface PosQuoteInput {
  session_id: string; lines: PosLineInput[]; coupon_code?: string | null;
  /** For per-customer coupon limits */
  customer_phone?: string | null;
}
export type PosQuoteLineProblem = 'out_of_stock' | 'not_enough_stock' | 'unavailable';
export interface PosQuoteLine {
  variant_id: string; name: string; variant_title: string; quantity: number; unit_price_amount: number;
  compare_at_amount: number | null; line_total_amount: number; available: number | null;
  problem: PosQuoteLineProblem | null;
}
/** Printed included VAT (Q52); null when tax display is off. */
export interface PosVatLine { rate_bps: number; amount: number }
export interface PosQuote {
  currency: string; lines: PosQuoteLine[]; items_count: number; subtotal_amount: number; discount_amount: number;
  coupon_code: string | null; vat: PosVatLine | null; total_amount: number;
}

// ----- Sale (§5.2, §6, P88D-9) -----
/** Labels Cash, bKash, Card. Split = several payments. */
export type PosPaymentMethod = 'cash' | 'bkash_personal' | 'card';
export const POS_PAYMENT_METHOD_LABELS: Record<PosPaymentMethod, string> = { cash: 'Cash', bkash_personal: 'bKash', card: 'Card' };
export const POS_PAYMENTS_MAX = 4;
export const POS_PAYMENT_REFERENCE_MAX = 32;
export interface PosPaymentInput {
  method: PosPaymentMethod;
  /** Amount applied to the sale (never includes change) */
  amount: number;
  /** bKash TrxID or card approval code (optional; ignored for cash) */
  reference?: string | null;
}
/** POST …/pos/sales (Idempotency-Key required). Omit `customer_id` and `customer` for a walk-in. */
export interface PosSaleInput {
  session_id: string; lines: PosLineInput[];
  customer_id?: string | null;
  customer?: { phone: string; name?: string | null } | null;
  coupon_code?: string | null; expected_total_amount: number;
  /** Σ amount = total; at most one cash entry */
  payments: PosPaymentInput[];
  /** Cash handed over; required with a cash payment; ≥ the cash amount */
  tendered_cash_amount?: number | null;
  sms_receipt: boolean;
  /** Resumed held sale; deleted by this sale. Already completed or deleted → 422 on `held_sale_id`. */
  held_sale_id?: string | null;
  note?: string | null;
}
/** Data for the 80 mm print layout (P88D-11), built with the store's `receipt_80mm` template config. */
export interface PosReceipt {
  language: 'en' | 'bn';
  shop: {
    name: string;
    /** The register location's address, else the store's */
    address: string | null; phone: string | null;
    /** Only when the template has show_bin */
    bin: string | null; logo_url: string | null;
  };
  /** The order number */
  number: string;
  placed_at: string; cashier_name: string; register_name: string;
  customer: { name: string; phone: string } | null;
  lines: { name: string; variant_title: string | null; sku: string | null; quantity: number; line_total_amount: number }[];
  subtotal_amount: number; discount_amount: number; coupon_code: string | null; vat: PosVatLine | null;
  total_amount: number; payments: { method: PosPaymentMethod; amount: number }[];
  tendered_cash_amount: number | null; change_amount: number; footer_text: string | null; currency: string;
}
export type PosPaidBy = PosPaymentMethod | 'split';
export interface PosSaleSummary {
  id: string; order_id: string; number: string; placed_at: string; register_name: string; cashier_name: string;
  /** null = walk-in */
  customer_name: string | null;
  items_count: number; paid_by: PosPaidBy; total_amount: number; refunded_amount: number; currency: string;
}
export type PosSmsReceiptStatus = 'not_requested' | 'no_phone' | 'queued' | 'sent' | 'failed';
export interface PosSale extends PosSaleSummary {
  order: Order; session_id: string; tendered_cash_amount: number | null; change_amount: number;
  sms_receipt_status: PosSmsReceiptStatus; receipt: PosReceipt;
}

// ----- History (§9, part B) -----
export type PosSalesDateFilter = 'today' | 'yesterday' | '7d' | 'custom';
/** §9 as built: page size; custom range limit (days). No `date` = today; with `q` and no `date`, every day. */
export const POS_SALES_PER_PAGE = 50;
export const POS_SALES_RANGE_MAX_DAYS = 366;
export interface PosSaleListFilters {
  date?: PosSalesDateFilter;
  /** YYYY-MM-DD (custom) */
  from?: string; to?: string;
  register_id?: string; method?: PosPaidBy;
  /** Order number or phone (exact) */
  q?: string; cursor?: string;
}
/** KPIs use the date range and `register_id` only (`method` and `q` narrow the list, not the KPIs). */
export interface PosSaleListMeta extends CursorMeta {
  summary: {
    sales_amount: number; receipts_count: number; average_sale_amount: number; returns_count: number; returns_amount: number;
  };
}

// ----- Held sales (§9, P88D-16, part B) -----
export const POS_HELD_SALES_MAX = 20;
export const POS_HELD_NOTE_MAX = 120;
export interface PosHeldSale {
  id: string; register_id: string; customer_id?: string | null; customer_name: string | null; customer_phone: string | null;
  coupon_code: string | null; note: string | null; lines: PosLineInput[]; items_count: number;
  /** At hold time; re-priced on resume */
  total_amount: number;
  currency: string; held_by: UserRef; created_at: string;
}
export interface PosHeldSaleInput {
  session_id: string; lines: PosLineInput[]; customer_id?: string | null;
  customer?: { phone: string; name?: string | null } | null; coupon_code?: string | null; note?: string | null;
}

// ----- Returns at the till (§9, P88D-17, part B; openapi 1.22.0) -----
/** The existing return reasons (the `return_requests` CHECK limits them); default `other`. */
export type PosReturnReason = ReturnReason;
export const POS_RETURN_REASONS: readonly PosReturnReason[] = [
  'wrong_size', 'damaged', 'wrong_item', 'changed_mind', 'refused_at_door', 'other',
];
/**
 * POST …/pos/sales/{sale}/returns (Idempotency-Key; route `pos.sell`, `orders.refund` checked first → 403 before 402).
 * Returnable per line = `quantity − restocked_quantity` (till returns always restock in full); more → 409
 * `return_not_allowed`. `note` is stored as the return's `customer_note` and the refund's note.
 */
export interface PosReturnInput {
  session_id: string; lines: { order_item_id: string; quantity: number }[]; refund_method: PosPaymentMethod;
  /** One of `POS_RETURN_REASONS` (API 422 otherwise); null/omitted = `other`. */
  reason?: PosReturnReason | null;
  note?: string | null;
}
export interface PosReturnResult { sale: PosSale; return_request: ReturnRequest; refund: Payment }

// ----- Errors and audit (§10, P88D-23) -----
/** `error.details` of 409 `register_already_open`. */
export interface RegisterAlreadyOpenDetails { session_id: string }
/** `error.details` of 422 `pos_payment_mismatch`. */
export interface PosPaymentMismatchDetails { total_amount: number; paid_amount: number }
/** `error.details` of 422 `close_note_required`. */
export interface CloseNoteRequiredDetails { variance_amount: number; tolerance_amount: number }
/** `error.details` of 409 `checkout_changed` on POST …/pos/sales: the message list and a fresh quote to show. */
export interface PosCheckoutChangedDetails { expected_total_amount: string[]; quote: PosQuote }
/** `error.details` of 422 `coupon_invalid` (also a free-shipping coupon at the till). */
export interface PosCouponInvalidDetails { code: string[] }
/** `error.details` of 404 `pos_code_not_found`: the code as sent. */
export interface PosCodeNotFoundDetails { code: string }
/** §10 error codes added by 8.8d (existing codes such as `out_of_stock`, `checkout_changed` keep their meaning). */
export type PosErrorCode =
  | 'register_name_taken' | 'register_limit_reached' | 'register_in_use' | 'register_already_open' | 'register_closed'
  | 'register_archived' | 'pos_payment_mismatch' | 'cash_tendered_short' | 'close_note_required' | 'drawer_short'
  | 'held_sales_limit' | 'pos_code_not_found' | 'no_phone'
  /** existing codes with POS-specific details */
  | 'checkout_changed' | 'coupon_invalid' | 'return_not_allowed';
export type PosAuditAction =
  | 'pos_register.created' | 'pos_register.updated' | 'pos_register.archived' | 'pos_register.unarchived'
  | 'pos_session.opened' | 'pos_session.closed' | 'pos_held_sale.deleted';
export const POS_AUDIT_ACTIONS: readonly PosAuditAction[] = [
  'pos_register.created', 'pos_register.updated', 'pos_register.archived', 'pos_register.unarchived',
  'pos_session.opened', 'pos_session.closed', 'pos_held_sale.deleted',
];

// ---------- SMS integration: credits, templates, sender IDs, SMS log (Phase 8.9a, PHASE-8-9A-CONTRACT §3–§9; openapi 1.23.0) ----------
/**
 * One gateway for every shop: the platform's REVE SMS account (no merchant gateway, no Disconnect, P89A-1). A message
 * is paid from the monthly plan allowance first (`sms_per_month` for transactional, `campaign_sms_per_month` for
 * marketing), then from the tenant's purchased SMS credits (1 credit = 1 SMS part, never expire), else it is skipped
 * (P89A-3 – P89A-6, ADR 0026). Credits never unlock a feature the plan lacks (a 0 allowance stays 0).
 */

// ----- Purposes, kinds, statuses (§3.4, P89A-4) -----
/** `sms_messages.purpose` values a merchant can see (account sign-in codes `otp_*` are never listed, P89A-21). */
export type SmsPurpose =
  | 'order_placed' | 'order_confirmed' | 'order_shipped' | 'order_cancelled' | 'order_updated' | 'payment_link'
  | 'pos_receipt' | 'checkout_otp' | 'campaign' | 'automation' | 'sms_test'
  /** Phase 8.8e (PHASE-8-8E P88E-11, P88E-12): transactional; `inbox_verify` never has a body preview */
  | 'inbox_verify' | 'inbox_reply';
export const SMS_PURPOSES: readonly SmsPurpose[] = [
  'order_placed', 'order_confirmed', 'order_shipped', 'order_cancelled', 'order_updated', 'payment_link',
  'pos_receipt', 'checkout_otp', 'campaign', 'automation', 'sms_test', 'inbox_verify', 'inbox_reply',
];
export const SMS_PURPOSE_LABELS: Record<SmsPurpose, string> = {
  order_placed: 'Order received', order_confirmed: 'Order confirmed', order_shipped: 'Shipped',
  order_cancelled: 'Order cancelled', order_updated: 'Order updated', payment_link: 'Payment link',
  pos_receipt: 'POS receipt', checkout_otp: 'Checkout code', campaign: 'Campaign', automation: 'Automation',
  sms_test: 'Test SMS', inbox_verify: 'Chat code', inbox_reply: 'Inbox reply',
};
/** transactional = `sms_per_month` purposes (+ `sms_test`); marketing = `campaign_sms_per_month` (campaign, automation). */
export type SmsKind = 'transactional' | 'marketing';
/** `skipped` (8.9a) = not sent because the allowance and the credits were both used up (`error_code: no_credits`). */
export type SmsMessageStatus = 'queued' | 'sent' | 'failed' | 'skipped';
export type SmsChargedFrom = 'allowance' | 'credits';
/** Never the provider's raw text (P89A-21). */
export type SmsErrorCode = 'provider_error' | 'no_credits';

// ----- Overview (§6.1, GET /stores/{store}/sms) -----
/** none = never bought and 0 left; empty = 0 left after a purchase; low = below the alert threshold (or < 100 with the alert off). */
export type SmsCreditStatus = 'none' | 'healthy' | 'low' | 'empty';
/** P89A-12 low-credit alert thresholds; null = off. */
export type SmsLowCreditThreshold = 100 | 200 | 500;
export const SMS_LOW_CREDIT_THRESHOLDS: readonly SmsLowCreditThreshold[] = [100, 200, 500];
export interface SmsAllowanceUsage {
  /** null = unlimited (Growth transactional) */
  limit: number | null; used: number; remaining: number | null;
  /** transactional counts messages; marketing counts SMS parts (unchanged from P5-26 / P85-13) */
  unit: 'messages' | 'parts';
}
export interface SmsSenderSummary {
  /** shared = the platform sender with the "{Shop}: " prefix; masked = the shop's approved sender ID, no prefix (P89A-17) */
  type: 'shared' | 'masked';
  sender_id: string | null;
  pending_request: SmsSenderIdRequest | null;
}
export interface SmsMonthStats {
  /** status `sent` this calendar month (store timezone), every listed purpose */
  messages_sent: number; messages_failed: number; messages_skipped: number;
  /** sent / (sent + failed); null when both are 0. Figma "Delivered" → "Sent successfully" (no delivery reports, P89A-22) */
  sent_success_rate: number | null;
  /** credits consumed − credits refunded this month */
  credits_used: number;
  /** checkout codes sent this month */
  otp_sent: number;
}
export interface SmsCreditsSummary {
  balance: number; status: SmsCreditStatus;
  /** floor(balance / average daily credits used over the last 30 days); null when nothing was used */
  estimated_days_left: number | null;
  low_credit_threshold: SmsLowCreditThreshold | null;
}
export interface SmsCapabilities {
  /** settings.manage */
  edit_templates: boolean;
  /** settings.manage | integrations.manage */
  send_test: boolean; view_log: boolean; view_sender_ids: boolean;
  /** integrations.manage */
  request_sender_id: boolean;
  /** billing.view */
  view_credit_history: boolean;
  /** billing.manage (owner) */
  buy_credits: boolean;
  /** billing.manage | settings.manage */
  edit_low_credit_alert: boolean;
}
export interface SmsOverview {
  gateway: {
    provider: 'revesms'; name: string;
    /** always `connected`: the platform gateway (P89A-1) */
    status: 'connected';
    /** first `sent` SMS of this store; null = none yet */
    active_since: string | null; last_sent_at: string | null;
  };
  sender: SmsSenderSummary;
  /** `store_settings.sms_language` (same field as Settings → Notifications) */
  language: 'bn' | 'en';
  allowance: { transactional: SmsAllowanceUsage; marketing: SmsAllowanceUsage };
  credits: SmsCreditsSummary;
  this_month: SmsMonthStats;
  /** PHASE-8-5 P85-15 quiet hours (fixed, read-only; marketing only) */
  quiet_hours: { from: string; to: string; timezone: string };
  can: SmsCapabilities;
}

// ----- Send test SMS (§6.2, POST /stores/{store}/sms/test) -----
/** To the acting member's verified phone; 5 per hour per member; counts like any transactional SMS. */
export interface SmsTestInput { language?: 'bn' | 'en' | null }
export interface SmsTestResult {
  sms_message_id: string; to_masked: string; status: 'sent'; charged_from: SmsChargedFrom; parts: number;
}

// ----- Templates (§7, P89A-7 – P89A-11) -----
/** Editable order SMS (+ POS receipt). `checkout_otp` is listed read-only. */
export type SmsTemplateEvent = CustomerSmsEvent | 'pos_receipt';
export type SmsTemplateKey = SmsTemplateEvent | 'checkout_otp';
export const SMS_TEMPLATE_EVENTS: readonly SmsTemplateEvent[] = [
  'order_placed', 'order_confirmed', 'order_shipped', 'order_cancelled', 'order_updated', 'payment_link', 'pos_receipt',
];
export type SmsMergeField =
  | 'first_name' | 'shop' | 'number' | 'total' | 'due' | 'carrier' | 'track_url' | 'amount' | 'url' | 'method' | 'footer' | 'code';
export const SMS_MERGE_FIELD_LABELS: Record<SmsMergeField, string> = {
  first_name: 'Customer first name', shop: 'Shop name', number: 'Order number', total: 'Order total',
  due: 'Amount to pay on delivery', carrier: 'Courier', track_url: 'Tracking link', amount: 'Amount to pay',
  url: 'Payment link', method: 'Payment method', footer: 'Receipt footer', code: 'Checkout code',
};
/** P89A-8: body 1–480 characters; the rendered sample must fit 3 SMS parts. */
export const SMS_TEMPLATE_BODY_MAX = 480;
export const SMS_TEMPLATE_MAX_PARTS = 3;
export interface SmsTemplatePreview { text: string; parts: number; encoding: SmsEncoding; characters: number }
export interface SmsTemplate {
  key: SmsTemplateKey; language: 'bn' | 'en'; label: string;
  /** Effective body (custom, else the default) with `{merge_field}` tags */
  body: string; default_body: string; is_custom: boolean;
  /** false only for `checkout_otp` */
  editable: boolean;
  /**
   * The Settings → Notifications toggle (`store_settings.customer_sms[key]`, one source of truth, P89A-10); null for
   * `pos_receipt` (cashier tick) and `checkout_otp` (Fake order guard rule).
   */
  enabled: boolean | null;
  merge_fields: SmsMergeField[];
  /** Merge fields the body must keep (`payment_link`: `url`) */
  required_fields: SmsMergeField[];
  /** Rendered with sample values and the shop's current sender (prefix dropped with a masked sender ID) */
  preview: SmsTemplatePreview;
  updated_at: string | null; updated_by: UserRef | null;
  /** 0 while not custom */
  revision: number;
}
/** PUT /stores/{store}/sms/templates/{key}/{language}. A body equal to the default resets it. */
export interface UpdateSmsTemplateInput { body: string; revision?: number }
/** POST /stores/{store}/sms/templates/preview (no save; same validation as PUT). */
export interface SmsTemplatePreviewInput { key: SmsTemplateKey; language: 'bn' | 'en'; body: string }
/** `error.details` of 422 `sms_template_too_long`. */
export interface SmsTemplateTooLongDetails { parts: number; max_parts: number }
/** `error.details` of 422 `sms_template_unknown_merge_field` / `sms_template_missing_merge_field`. */
export interface SmsTemplateFieldsDetails { fields: string[] }

// ----- Sender ID (§8, P89A-13 – P89A-17) -----
export type SmsSenderIdStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'superseded' | 'revoked';
/** 3–11 letters and digits, at least one letter (BTRC masking rule). */
export const SMS_SENDER_ID_PATTERN = /^(?=.*[A-Za-z])[A-Za-z0-9]{3,11}$/;
export const SMS_SENDER_ID_NOTE_MAX = 300;
/** Trade licence: JPG/PNG/WebP/PDF ≤ 5 MB, sniffed, private (same rules as expense receipts). */
export const SMS_SENDER_ID_DOCUMENT_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;
export type SmsSenderIdDocumentMime = (typeof SMS_SENDER_ID_DOCUMENT_MIMES)[number];
export const SMS_SENDER_ID_DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;
export interface SmsSenderIdDocument { mime: SmsSenderIdDocumentMime; size_bytes: number; filename: string }
/** What the sender ID will carry (BTRC asks); promotions are not offered in 8.9a (Q263). */
export type SmsSenderIdUse = 'order_updates' | 'otp' | 'pos_receipts';
export const SMS_SENDER_ID_USES: readonly SmsSenderIdUse[] = ['order_updates', 'otp', 'pos_receipts'];
export const SMS_SENDER_ID_USE_LABELS: Record<SmsSenderIdUse, string> = { order_updates: 'Order updates', otp: 'OTP codes', pos_receipts: 'POS receipts' };
export interface SmsSenderIdRequest {
  id: string; sender_id: string; status: SmsSenderIdStatus;
  /** Business name as on the trade licence (2–120) */
  business_name: string;
  uses: SmsSenderIdUse[];
  note: string | null;
  document: SmsSenderIdDocument;
  requested_by: UserRef | null; requested_at: string;
  reviewed_at: string | null;
  /** Rejection or revocation reason written by Store Plix staff (shown to the merchant); null otherwise */
  decision_reason: string | null;
}
export interface SmsSenderIdList {
  /** The approved sender ID in use, else null (shared sender) */
  active: SmsSenderIdRequest | null;
  pending: SmsSenderIdRequest | null;
  /** Newest first, at most 20, every status */
  history: SmsSenderIdRequest[];
}
/**
 * POST /stores/{store}/sms/sender-ids (multipart `sender_id`, `business_name`, `uses[]`, `rights_confirmed`, `document`,
 * `note`). `rights_confirmed` = the "This name belongs to my business and I have the right to use it." tick (required).
 */
export interface SmsSenderIdRequestInput {
  sender_id: string; business_name: string; uses: SmsSenderIdUse[]; rights_confirmed: true;
  document: Blob; filename?: string; note?: string | null;
}

// ----- SMS log (§9, P89A-19 – P89A-21) -----
export const SMS_LOG_WINDOW_DAYS = 90;
export const SMS_LOG_PER_PAGE = 50;
/** Phase 8.8e: `conversation` = an Inbox conversation (`inbox_reply`; label = contact name). */
export type SmsReferenceType = 'order' | 'campaign' | 'automation' | 'pos_sale' | 'conversation';
export interface SmsLogEntry {
  id: string; created_at: string;
  /** e.g. "01711-•••211" */
  to_masked: string;
  purpose: SmsPurpose; kind: SmsKind; status: SmsMessageStatus;
  /** null on rows sent before 8.9a or skipped */
  parts: number | null; charged_from: SmsChargedFrom | null;
  /** masked sender used; null = shared sender */
  sender_id: string | null;
  /** ≤ 160 characters, links shown as "[link]"; always null for checkout codes; null after 90 days */
  body_preview: string | null;
  error_code: SmsErrorCode | null;
  reference: { type: SmsReferenceType; id: string; label: string } | null;
}
export interface SmsLogFilters {
  purpose?: SmsPurpose[]; status?: SmsMessageStatus[];
  /** YYYY-MM-DD, store timezone, within the last 90 days */
  from?: string; to?: string;
  /** Exact phone (any local format; normalised to 8801…) */
  phone?: string;
  cursor?: string;
}

// ----- Credits (§5, P89A-3 – P89A-6, P89A-9, P89A-12) -----
export type SmsCreditPackCode = 'credits_1000' | 'credits_5000' | 'credits_10000';
/** Prices from `config/sms.php` (BDT paisa, VAT included); defaults ৳350 / ৳1,600 / ৳3,000. */
export interface SmsCreditPack { code: SmsCreditPackCode; credits: number; price_amount: number; currency: 'BDT' }
export interface SmsCreditAccount extends SmsCreditsSummary {
  packs: SmsCreditPack[];
  /** Configured platform gateways (as `BillingInvoiceListMeta.providers`) */
  providers: GatewayProvider[];
  /** The open `sms_credits` invoice (≤ 1 per tenant; expires after 24 h) */
  open_invoice: BillingInvoiceSummary | null;
  last_purchase_at: string | null;
}
/** PATCH /billing/sms-credits */
export interface UpdateSmsCreditSettingsInput { low_credit_threshold: SmsLowCreditThreshold | null }
/** POST /billing/sms-credits/purchase (Idempotency-Key). Owner only. */
export interface SmsCreditPurchaseInput { pack: SmsCreditPackCode; provider: GatewayProvider }
export interface SmsCreditPurchase { invoice: BillingInvoice; payment: BillingPayment }
export type SmsCreditLedgerType = 'purchase' | 'consume' | 'refund' | 'admin_adjust';
export interface SmsCreditLedgerEntry {
  id: string; type: SmsCreditLedgerType;
  /** signed: + purchase / refund / grant, − consume / deduction */
  credits: number; balance_after: number; created_at: string;
  invoice: { id: string; number: string } | null;
  sms_message_id: string | null;
  /** admin_adjust only (shown to the merchant) */
  reason: string | null;
}
/** Ledger list: newest first; `filter[type]` optional; consume rows of one day are NOT grouped (raw ledger). */
export interface SmsCreditLedgerFilters { type?: SmsCreditLedgerType[]; cursor?: string }

// ----- Errors and audit (§10, §11) -----
/** `error.details` of 402 `sms_credits_exhausted` (test SMS). */
export interface SmsCreditsExhaustedDetails { allowance_remaining: number | null; credits: number; needed: number }
/** `error.details` of 409 `sender_id_request_pending`. */
export interface SenderIdRequestPendingDetails { request_id: string }
export type SmsErrorCodeName =
  | 'sms_credits_exhausted' | 'phone_not_verified' | 'provider_error'
  | 'sms_template_read_only' | 'sms_template_unknown_merge_field' | 'sms_template_missing_merge_field'
  | 'sms_template_link_not_allowed' | 'sms_template_too_long'
  | 'sender_id_request_pending' | 'sender_id_taken' | 'sender_id_reserved' | 'sender_id_unchanged'
  | 'sms_credits_insufficient';
export type SmsAuditAction =
  | 'sms.test_sent' | 'sms_template.updated' | 'sms_template.reset'
  | 'sender_id.requested' | 'sender_id.cancelled' | 'sender_id.approved' | 'sender_id.rejected' | 'sender_id.revoked'
  | 'sender_id.document_viewed' | 'sms_credits.purchased' | 'sms_credits.adjusted' | 'sms_credits.alert_updated';
export const SMS_AUDIT_ACTIONS: readonly SmsAuditAction[] = [
  'sms.test_sent', 'sms_template.updated', 'sms_template.reset',
  'sender_id.requested', 'sender_id.cancelled', 'sender_id.approved', 'sender_id.rejected', 'sender_id.revoked',
  'sender_id.document_viewed', 'sms_credits.purchased', 'sms_credits.adjusted', 'sms_credits.alert_updated',
];

// ----- Super admin (§10.3, P89A-14, P89A-18) -----
export interface AdminSenderIdRequest extends SmsSenderIdRequest {
  tenant: AdminShopRef;
  requested_by_email: string | null;
  reviewed_by: { id: string; name: string } | null;
  /** The shop's currently approved sender ID (replaced on approval), else null */
  current_sender_id: string | null;
}
export interface AdminSenderIdFilters {
  /** default `pending` */
  status?: SmsSenderIdStatus;
  /** sender ID or shop name, ≥ 2 characters */
  q?: string;
  page?: number; per_page?: number;
}
export interface AdminSenderIdListMeta extends PaginationMeta { counts: { pending: number } }
/** Review needs platform permission `manage_domains` (super_admin, support; P89A-14). `provider_registered` must be true: staff confirm the ID is registered on the REVE SMS account. */
export interface AdminApproveSenderIdInput { provider_registered: true; reason: string }
/** `reason` is shown to the merchant. */
export interface AdminRejectSenderIdInput { reason: string }
export interface AdminSmsCredits {
  balance: number; status: SmsCreditStatus; low_credit_threshold: SmsLowCreditThreshold | null;
  used_this_month: number; purchased_total: number; last_purchase_at: string | null;
}
/** ± credits, never 0, |credits| ≤ 1,000,000; a deduction can't take the balance below 0 (422 `sms_credits_insufficient`). */
export interface AdminSmsCreditAdjustInput { credits: number; reason: string }
export const SMS_CREDIT_ADJUST_MAX = 1_000_000;

// ---------- Platform SMS provider (Phase 8.9b, PHASE-8-9B-CONTRACT §3–§11; openapi 1.24.0) ----------
/**
 * SMS that Store Plix itself sends to merchants (registration, invoices and billing, sign-in codes, promotional
 * broadcasts) and the gateway every SMS goes through. Providers live in the database (`sms_providers`), configured by
 * super admins (platform permission `manage_settings`): one **primary** and an optional **failover**. The environment
 * REVE credentials stay the bootstrap fallback while no database primary exists (P89B-2). Shop SMS (8.9a) keep their
 * charging and texts; they only gain failover (P89B-9).
 */

// ----- Drivers and providers (§4, P89B-1 – P89B-10) -----
/** `revesms` and `http` are built; the others are listed as "Coming soon" until their APIs are verified (Q274). */
export type SmsProviderDriverCode = 'revesms' | 'ssl_wireless' | 'alpha_sms' | 'bulksmsbd' | 'http';
export const SMS_PROVIDER_DRIVER_CODES: readonly SmsProviderDriverCode[] = ['revesms', 'ssl_wireless', 'alpha_sms', 'bulksmsbd', 'http'];
export type SmsProviderDriverStatus = 'available' | 'coming_soon';
/** One input of the configure drawer. `secret` fields are write-only: the API returns only their last 4 characters. */
export interface SmsProviderField {
  key: string; label: string; secret: boolean; required: boolean;
  /** e.g. "Use an https:// address." or the provider portal page to copy it from */
  hint: string | null;
}
/** `GET /admin/sms/drivers` (config catalogue; prices are list prices in paisa per SMS part, VAT included). */
export interface SmsProviderDriverInfo {
  code: SmsProviderDriverCode; name: string; status: SmsProviderDriverStatus; recommended: boolean; btrc_approved: boolean;
  price_masking_paisa: number | null; price_non_masking_paisa: number | null;
  /** `dlr` is always false in 8.9b (no delivery reports, Q267); `balance` = the driver can read the gateway balance */
  features: { masking: boolean; dlr: boolean; unicode: boolean; balance: boolean };
  credential_fields: SmsProviderField[];
  /** non-secret connection fields (account ID, endpoint …) */
  settings_fields: SmsProviderField[];
  default_base_url: string | null;
}
/** draft = configured, never activated; inactive = a former primary or failover; removed = credentials deleted, row kept for history. */
export type SmsProviderRole = 'draft' | 'primary' | 'failover' | 'inactive' | 'removed';
/**
 * What a provider carries. `shop` = every merchant-to-customer SMS of 8.9a (order updates, checkout codes, receipts,
 * campaigns, automations). The primary must carry `shop`, `registration`, `billing` and `security` (P89B-6).
 */
export type SmsMessageGroup = 'shop' | 'registration' | 'billing' | 'security' | 'promotional';
export const SMS_MESSAGE_GROUPS: readonly SmsMessageGroup[] = ['shop', 'registration', 'billing', 'security', 'promotional'];
export const SMS_PRIMARY_REQUIRED_GROUPS: readonly SmsMessageGroup[] = ['shop', 'registration', 'billing', 'security'];
export const SMS_MESSAGE_GROUP_LABELS: Record<SmsMessageGroup, string> = {
  shop: 'Shop SMS', registration: 'Registration', billing: 'Invoice & billing', security: 'Login & security', promotional: 'Promotional',
};
/** healthy = last sends accepted; failing = consecutive provider failures below the switch threshold; failed_over = traffic is on the failover; unknown = nothing sent yet. */
export type SmsProviderHealth = 'healthy' | 'failing' | 'failed_over' | 'unknown';
export type SmsProviderTestStatus = 'passed' | 'failed';
/** Generic HTTP driver (P89B-3): how to call a provider that is not built in. https only; no private hosts. */
export interface SmsHttpMapping {
  method: 'POST' | 'GET';
  body_format: 'json' | 'form' | 'query';
  /** request parameter names for the phone (`8801…`), the text and the sender ID */
  to_param: string; text_param: string; sender_param: string;
  /** request parameter name for each credential field key, e.g. `{ "api_key": "apikey" }` */
  credential_params: Record<string, string>;
  /** dot path in the JSON response and the value that means "accepted", e.g. `status` = `0` */
  success_path: string; success_value: string;
  /** dot path of the provider message id, or null */
  message_id_path: string | null;
}
export interface SmsProviderSettings {
  /** REVE "Account ID" and similar; null when the driver has none */
  account_id: string | null;
  /** https only (422 `validation_failed`: "Use an https:// address.") */
  base_url: string;
  /** only for `driver = 'http'` */
  http: SmsHttpMapping | null;
}
/** low = below `low_threshold_paisa`; unsupported = the driver can't read a balance; error = the last fetch failed. */
export type SmsBalanceStatus = 'ok' | 'low' | 'unsupported' | 'error' | 'unknown';
export interface SmsGatewayBalance {
  status: SmsBalanceStatus;
  amount_paisa: number | null; currency: 'BDT'; fetched_at: string | null;
  /** floor(amount / masking price); null when either is unknown */
  approx_parts: number | null;
  /** floor(amount / (spend_7d / 7)); null when nothing was spent */
  days_left: number | null;
  /** estimated: Σ parts × masking price of SMS this provider accepted in the last 7 days */
  spend_7d_paisa: number;
  low_threshold_paisa: number | null;
  alert_email: boolean; alert_in_app: boolean;
}
export interface SmsProvider {
  id: string; driver: SmsProviderDriverCode; name: string; role: SmsProviderRole;
  /** field key → `••••` + last 4 characters; secrets are never returned (P89B-4) */
  credentials_hint: Record<string, string>;
  settings: SmsProviderSettings;
  default_sender_id: string;
  promotional_sender_id: string | null;
  /** pending = "Pending BTRC": promotional SMS pause until it is approved */
  promotional_sender_status: 'approved' | 'pending' | null;
  message_groups: SmsMessageGroup[];
  rate_limit_per_minute: number;
  /** failover rules (P89B-8): switch after n consecutive provider failures or one call slower than the timeout */
  failover_after_failures: number; failover_timeout_seconds: number;
  price_masking_paisa: number | null; price_non_masking_paisa: number | null;
  balance: SmsGatewayBalance;
  health: SmsProviderHealth;
  /** sent / (sent + failed) of the last 24 h through this provider, percent with one decimal; null when none */
  accepted_rate_24h: number | null;
  last_sent_at: string | null;
  last_test: { at: string; status: SmsProviderTestStatus; error_code: SmsProviderErrorCode | null; by: { id: string; name: string } | null } | null;
  /** true when the connection changed after the last passed test: activation needs a new passing test */
  test_required: boolean;
  credentials_rotated_at: string | null; credentials_rotated_by: { id: string; name: string } | null;
  activated_at: string | null; created_at: string;
  revision: number;
}
/** database = a primary is configured; environment = bootstrap from `REVESMS_*` env (no database primary yet); none = nothing can send. */
export type SmsProviderSource = 'database' | 'environment' | 'none';
export type PlatformSmsAlertCode = 'no_provider' | 'low_balance' | 'balance_unavailable' | 'failover_active' | 'promotional_paused';
export interface PlatformSmsAlert {
  code: PlatformSmsAlertCode; severity: 'danger' | 'warning' | 'info';
  message: string; provider_id: string | null;
}
/** Figma 2111:9331 "What's waiting" (last 24 h, per group). */
export interface SmsWaitingRow { group: SmsMessageGroup; queued: number; failed_24h: number }
export interface PlatformSmsRecentError {
  id: string; at: string; provider: { id: string; name: string } | null;
  error_code: PlatformSmsErrorCode;
  /** our own short text or the provider's text with credentials redacted (≤ 200) — staff only, never shown to merchants */
  detail: string | null;
  type: PlatformSmsType | 'shop' | 'test';
  to_masked: string;
  /** failed_over = the failover sent it; retrying = still inside the 30-minute window */
  result: 'failed' | 'failed_over' | 'retrying';
}
/** `GET /admin/sms/providers`. */
export interface SmsProviderOverview {
  source: SmsProviderSource;
  primary: SmsProvider | null; failover: SmsProvider | null;
  /** draft and inactive providers (removed ones are not listed) */
  others: SmsProvider[];
  /** the bootstrap account from the environment; null when a database primary exists */
  environment: { driver: 'revesms' | 'log' | 'fake'; caller_id: string | null; credentials_hint: Record<string, string> } | null;
  failover_active: boolean;
  waiting: SmsWaitingRow[];
  recent_errors: PlatformSmsRecentError[];
  alerts: PlatformSmsAlert[];
}
export interface CreateSmsProviderInput {
  driver: SmsProviderDriverCode;
  /** 2–60, unique (case-insensitive) among providers that are not removed; typed to confirm activation and removal */
  name: string;
  /** every required credential field of the driver (write-only) */
  credentials: Record<string, string>;
  settings: SmsProviderSettings;
  default_sender_id: string;
  promotional_sender_id?: string | null;
  promotional_sender_status?: 'approved' | 'pending' | null;
  message_groups: SmsMessageGroup[];
  rate_limit_per_minute?: number;
  failover_after_failures?: number; failover_timeout_seconds?: number;
  price_masking_paisa?: number | null; price_non_masking_paisa?: number | null;
  low_threshold_paisa?: number | null; alert_email?: boolean; alert_in_app?: boolean;
}
/** No credentials here (use rotate). `settings.base_url` / `account_id` of a primary or failover change only through rotate (they need a test). */
export interface UpdateSmsProviderInput {
  revision: number;
  name?: string;
  settings?: Partial<SmsProviderSettings>;
  default_sender_id?: string;
  promotional_sender_id?: string | null;
  promotional_sender_status?: 'approved' | 'pending' | null;
  message_groups?: SmsMessageGroup[];
  rate_limit_per_minute?: number;
  failover_after_failures?: number; failover_timeout_seconds?: number;
  price_masking_paisa?: number | null; price_non_masking_paisa?: number | null;
  low_threshold_paisa?: number | null; alert_email?: boolean; alert_in_app?: boolean;
}
/** Any BD mobile (normalised `8801…`); the drawer pre-fills the admin's own phone. */
export interface SmsProviderTestInput { phone: string }
export interface SmsProviderTestResult {
  status: SmsProviderTestStatus;
  latency_ms: number | null; parts: number;
  provider_message_id: string | null;
  /** balance read during the test (null = unsupported or failed) */
  balance_paisa: number | null;
  error_code: SmsProviderErrorCode | null;
  detail: string | null;
  to_masked: string;
}
/**
 * `role: 'primary'` needs `confirm_name` = the provider name (trimmed, case-insensitive; 422 `confirmation_mismatch`).
 * Both roles need a passed test after the last connection change (409 `sms_provider_test_required`).
 */
export interface ActivateSmsProviderInput {
  role: 'primary' | 'failover';
  confirm_name?: string;
  /** primary only: the replaced primary becomes the failover (default true), else inactive */
  keep_previous_as_failover?: boolean;
}
/** Sends a test with the NEW credentials first; only a passing test swaps them in (P89B-5). */
export interface RotateSmsProviderCredentialsInput {
  credentials: Record<string, string>;
  settings?: { account_id?: string | null; base_url?: string };
  phone: string;
}
export interface RemoveSmsProviderInput { confirm_name: string }

// ----- Platform message types and templates (§6, P89B-11 – P89B-15) -----
export type PlatformSmsGroup = 'registration' | 'billing' | 'security' | 'promotional';
export type PlatformSmsType =
  | 'welcome' | 'phone_verification'
  | 'invoice_issued' | 'payment_received' | 'payment_due' | 'plan_expiring'
  | 'sign_in_code' | 'password_reset_code'
  | 'broadcast';
export const PLATFORM_SMS_TYPES: readonly PlatformSmsType[] = [
  'welcome', 'phone_verification', 'invoice_issued', 'payment_received', 'payment_due', 'plan_expiring',
  'sign_in_code', 'password_reset_code', 'broadcast',
];
export const PLATFORM_SMS_TYPE_GROUP: Record<PlatformSmsType, PlatformSmsGroup> = {
  welcome: 'registration', phone_verification: 'registration',
  invoice_issued: 'billing', payment_received: 'billing', payment_due: 'billing', plan_expiring: 'billing',
  sign_in_code: 'security', password_reset_code: 'security',
  broadcast: 'promotional',
};
export const PLATFORM_SMS_TYPE_LABELS: Record<PlatformSmsType, string> = {
  welcome: 'Welcome', phone_verification: 'Phone verification code',
  invoice_issued: 'Invoice issued', payment_received: 'Payment received', payment_due: 'Payment due or failed', plan_expiring: 'Plan expiring',
  sign_in_code: 'Sign-in code', password_reset_code: 'Password reset code',
  broadcast: 'Broadcasts',
};
/** Always on, text not editable (account codes; sent in English, byte for byte as today). */
export const PLATFORM_SMS_LOCKED_TYPES: readonly PlatformSmsType[] = ['phone_verification', 'sign_in_code', 'password_reset_code'];
/** `sms_messages.purpose` per platform type (`otp_*` keep their existing values). */
export const PLATFORM_SMS_PURPOSES: Record<PlatformSmsType, string> = {
  welcome: 'platform_welcome', phone_verification: 'otp_verify_phone',
  invoice_issued: 'platform_invoice_issued', payment_received: 'platform_payment_received',
  payment_due: 'platform_payment_due', plan_expiring: 'platform_plan_expiring',
  sign_in_code: 'otp_login', password_reset_code: 'otp_reset_password',
  broadcast: 'platform_broadcast',
};
export type PlatformSmsMergeField = 'merchant_name' | 'store_name' | 'invoice_no' | 'amount' | 'due_date' | 'plan' | 'link' | 'otp';
/** default = the provider's default sender ID ("Storeplix"); promotional = its promotional mask. Fixed by group (P89B-13). */
export type PlatformSmsSender = 'default' | 'promotional';
export interface PlatformSmsTemplate {
  language: 'bn' | 'en';
  /** effective body (custom, else the default) */
  body: string; default_body: string; is_custom: boolean;
  /** render with sample data (§6.3) */
  preview: string; parts: number;
  /** 0 when not custom */
  revision: number;
  updated_at: string | null; updated_by: { id: string; name: string } | null;
}
export interface PlatformSmsMessageType {
  type: PlatformSmsType; group: PlatformSmsGroup; label: string;
  /** "When: …" line, e.g. "A renewal invoice is issued" */
  trigger: string;
  locked: boolean;
  /** false for locked types and `broadcast` (its text is written per broadcast) */
  editable: boolean;
  /** null = no switch (locked types are always on) */
  enabled: boolean | null;
  sender: PlatformSmsSender;
  merge_fields: PlatformSmsMergeField[]; required_fields: PlatformSmsMergeField[];
  /** bn then en; empty for `broadcast` */
  templates: PlatformSmsTemplate[];
  sent_this_month: number;
}
export interface PlatformSmsGroupInfo {
  group: PlatformSmsGroup;
  sender_id: string | null;
  /** the provider currently carrying the group (null = none can; id null = environment) */
  provider: { id: string | null; name: string } | null;
  rate_limit_per_minute: number | null;
}
export interface PlatformSmsMessageTypesMeta {
  kpis: { sent_this_month: number; codes_this_month: number; promotional_this_month: number; cost_this_month_paisa: number };
  groups: PlatformSmsGroupInfo[];
}
export interface UpdatePlatformSmsMessageTypeInput { enabled: boolean }
export interface UpdatePlatformSmsTemplateInput { body: string; revision: number }
export interface PlatformSmsPreviewInput { type: PlatformSmsType; language: 'bn' | 'en'; body: string }
export interface PlatformSmsPreview { text: string; parts: number; encoding: SmsEncoding; characters: number }
/** Sends the given (or saved) text with sample data to `phone`. */
export interface PlatformSmsTestInput { language: 'bn' | 'en'; phone: string; body?: string }
export interface PlatformSmsTestResult {
  sms_message_id: string; status: SmsMessageStatus; to_masked: string; parts: number;
  provider: { id: string | null; name: string } | null;
}

// ----- Promotional broadcasts (§7, P89B-16 – P89B-22) -----
export type PlatformSmsAudienceKind = 'all' | 'plan' | 'status' | 'trial_ending';
export interface PlatformSmsAudience {
  kind: PlatformSmsAudienceKind;
  /** kind = plan: plan codes (≥ 1) */
  plans?: string[];
  /** kind = status: subscription statuses (≥ 1) */
  statuses?: SubscriptionStatus[];
}
export type PlatformSmsBroadcastStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'cancelled' | 'failed';
export type PlatformSmsSkipReason = 'opted_out' | 'no_verified_phone' | 'weekly_cap' | 'suspended' | 'duplicate';
export interface PlatformSmsBroadcastEstimate {
  recipients: number;
  skipped: Record<PlatformSmsSkipReason, number>;
  /** parts per SMS including the STOP footer, per language; `parts_per_sms` = the larger */
  parts_bn: number; parts_en: number; parts_per_sms: number;
  total_parts: number; cost_paisa: number;
  balance_paisa: number | null; balance_after_paisa: number | null;
  /** balance after is below the provider's low-balance threshold */
  below_alert: boolean;
  sender_id: string | null; sender_status: 'approved' | 'pending' | null;
  checks: { sending_hours: boolean; stop_footer: true; opt_outs_honoured: true; weekly_cap: number };
}
export interface PlatformSmsBroadcast {
  id: string; name: string; body_bn: string; body_en: string;
  audience: PlatformSmsAudience; status: PlatformSmsBroadcastStatus;
  /** null = send now (when confirmed) */
  scheduled_at: string | null; started_at: string | null; finished_at: string | null;
  /** the estimate confirmed at schedule time (null for drafts) */
  estimate: PlatformSmsBroadcastEstimate | null;
  counts: { recipients: number; sent: number; failed: number; skipped: number; pending: number };
  created_by: { id: string; name: string } | null;
  confirmed_by: { id: string; name: string } | null; confirmed_at: string | null;
  cancelled_at: string | null;
  /** failed only: `provider_unavailable` | `promotional_sender_not_approved` */
  failure_reason: string | null;
  revision: number; created_at: string;
}
export interface PlatformSmsBroadcastInput {
  /** internal name 2–80 */
  name: string;
  /** both required, 1–480 each; merge fields merchant_name, store_name, plan, link; no typed links */
  body_bn: string; body_en: string;
  audience: PlatformSmsAudience;
  /** ISO date-time; 09:00–21:00 Asia/Dhaka, ≥ now + 5 min, ≤ now + 30 days; null = send now */
  scheduled_at: string | null;
}
export interface UpdatePlatformSmsBroadcastInput extends Partial<PlatformSmsBroadcastInput> { revision: number }
export interface PlatformSmsBroadcastEstimateInput { audience: PlatformSmsAudience; body_bn: string; body_en: string }
/**
 * Typed confirmation (P89B-19): `confirm_recipients` must equal the recipient count of a fresh estimate, else 409
 * `broadcast_estimate_changed` with the new estimate in `details`.
 */
export interface SchedulePlatformSmsBroadcastInput { acknowledged: true; confirm_recipients: number; revision: number }
export interface PlatformSmsBroadcastTestInput { language: 'bn' | 'en'; phone: string; body_bn: string; body_en: string }
export interface PlatformSmsBroadcastFilters { status?: PlatformSmsBroadcastStatus[]; page?: number; per_page?: number }
export interface PlatformSmsBroadcastListMeta extends PaginationMeta {
  kpis: { broadcasts_this_month: number; sent_success_rate: number | null; opted_out_total: number; spend_this_month_paisa: number };
}
export interface PlatformSmsAudienceCounts {
  all: number;
  plans: { code: string; name: string; count: number }[];
  statuses: Record<SubscriptionStatus, number>;
  trial_ending: number;
}
export type PlatformSmsRecipientStatus = 'pending' | 'sent' | 'failed' | 'skipped';
export interface PlatformSmsBroadcastRecipient {
  id: string; tenant: AdminShopRef; to_masked: string | null; language: 'bn' | 'en';
  status: PlatformSmsRecipientStatus; skip_reason: PlatformSmsSkipReason | null;
  parts: number | null; sent_at: string | null;
}
export const PLATFORM_SMS_WEEKLY_CAP = 2;
/** Asia/Dhaka sending window for promotional SMS: [09:00, 21:00). */
export const PLATFORM_SMS_SENDING_HOURS = { from: '09:00', to: '21:00', timezone: 'Asia/Dhaka' } as const;
/** Appended by the server to every promotional SMS (counted in parts). `{url}` = the per-recipient opt-out link. */
export const PLATFORM_SMS_STOP_FOOTER = { bn: 'বন্ধ করতে: {url}', en: 'STOP: {url}' } as const;

// ----- Platform SMS log (§8, P89B-24) -----
export type PlatformSmsErrorCode = 'provider_error' | 'provider_unavailable' | 'provider_timeout' | 'provider_auth' | 'no_route';
/** Error codes of a provider test or rotation. */
export type SmsProviderErrorCode = 'provider_error' | 'provider_unavailable' | 'provider_timeout' | 'provider_auth';
export interface PlatformSmsLogEntry {
  id: string; created_at: string; to_masked: string;
  merchant: AdminShopRef | null;
  type: PlatformSmsType | 'test'; group: PlatformSmsGroup | null;
  status: SmsMessageStatus;
  /** ≤ 160 chars, links → `[link]`; always null for codes (`body_hidden`) and after 90 days */
  body_preview: string | null;
  /** true for codes: shown as a lock + "Code hidden" (also in CSV) */
  body_hidden: boolean;
  parts: number | null;
  provider: { id: string | null; name: string } | null;
  error_code: PlatformSmsErrorCode | null;
}
export interface PlatformSmsLogFilters {
  /** a full phone number (exact) or a shop name (≥ 2) */
  q?: string;
  status?: SmsMessageStatus[];
  group?: PlatformSmsGroup[];
  /** YYYY-MM-DD, Asia/Dhaka, ≥ today − 90 days */
  from?: string; to?: string;
  cursor?: string;
}

// ----- Merchant opt-out from Store Plix promotional SMS (§7.6, P89B-21) -----
export type PlatformPromoSmsOptOutSource = 'account' | 'link';
/** `GET|PATCH /account/sms-preferences` (signed-in user, no tenant). */
export interface SmsPreferences {
  /** receive Store Plix offers and news by SMS */
  promotional: boolean;
  opted_out_at: string | null; source: PlatformPromoSmsOptOutSource | null;
  phone_masked: string | null; phone_verified: boolean;
}
export interface UpdateSmsPreferencesInput { promotional: boolean }
/** `GET /platform-sms/opt-out/{code}` (public; GET never opts out). */
export interface PlatformSmsOptOutLookup { status: 'subscribed' | 'opted_out'; phone_masked: string }

// ----- Errors and audit (§9, §10) -----
export type PlatformSmsErrorCodeName =
  | 'sms_provider_test_required' | 'sms_provider_test_failed' | 'sms_provider_is_primary' | 'sms_provider_driver_unavailable'
  | 'sms_provider_name_taken' | 'confirmation_mismatch' | 'platform_sms_type_locked' | 'broadcasts_pending'
  | 'platform_sms_template_unknown_merge_field' | 'platform_sms_template_missing_merge_field'
  | 'platform_sms_template_link_not_allowed' | 'platform_sms_template_too_long'
  | 'outside_sending_hours' | 'broadcast_estimate_changed' | 'promotional_sender_not_approved'
  | 'gateway_balance_insufficient' | 'broadcast_empty_audience' | 'platform_sms_type_disabled' | 'export_too_large';
/** `error.details` of 422 `gateway_balance_insufficient`. */
export interface GatewayBalanceInsufficientDetails { cost_paisa: number; balance_paisa: number }
/** `error.details` of 422 `sms_provider_test_failed`. */
export interface SmsProviderTestFailedDetails { error_code: SmsProviderErrorCode; detail: string | null }
export type PlatformSmsAuditAction =
  | 'sms_provider.created' | 'sms_provider.updated' | 'sms_provider.tested' | 'sms_provider.activated'
  | 'sms_provider.credentials_rotated' | 'sms_provider.rotation_failed' | 'sms_provider.removed'
  | 'sms_provider.failover_started' | 'sms_provider.failover_ended' | 'sms_provider.low_balance'
  | 'platform_sms_type.updated' | 'platform_sms_template.updated' | 'platform_sms_template.reset' | 'platform_sms.test_sent'
  | 'platform_sms_broadcast.created' | 'platform_sms_broadcast.updated' | 'platform_sms_broadcast.deleted'
  | 'platform_sms_broadcast.scheduled' | 'platform_sms_broadcast.cancelled' | 'platform_sms_broadcast.finished'
  | 'platform_sms.log_exported' | 'platform_sms.opted_out' | 'platform_sms.opted_in';
export const PLATFORM_SMS_AUDIT_ACTIONS: readonly PlatformSmsAuditAction[] = [
  'sms_provider.created', 'sms_provider.updated', 'sms_provider.tested', 'sms_provider.activated',
  'sms_provider.credentials_rotated', 'sms_provider.rotation_failed', 'sms_provider.removed',
  'sms_provider.failover_started', 'sms_provider.failover_ended', 'sms_provider.low_balance',
  'platform_sms_type.updated', 'platform_sms_template.updated', 'platform_sms_template.reset', 'platform_sms.test_sent',
  'platform_sms_broadcast.created', 'platform_sms_broadcast.updated', 'platform_sms_broadcast.deleted',
  'platform_sms_broadcast.scheduled', 'platform_sms_broadcast.cancelled', 'platform_sms_broadcast.finished',
  'platform_sms.log_exported', 'platform_sms.opted_out', 'platform_sms.opted_in',
];

// ---------- Inbox on own channels (Phase 8.8e, PHASE-8-8E-CONTRACT §3–§14; openapi 1.25.0) ----------
/**
 * One merchant Inbox for website chat (SMS-verified guests), order-page Messages and email replies (P88E-1). One
 * conversation per contact per channel thread (P88E-2); Open / Pending / Closed, a shopper message reopens it for its
 * assignee (P88E-5); internal notes are staff-only (P88E-6). Permission `inbox.manage` (P88E-3); no plan gate (P88E-19).
 * Realtime = polling with ETag/304 and `after` cursors (P88E-17). Messenger / WhatsApp / Instagram and AI drafting: 8.8f.
 */

// ----- Enums and constants (§3) -----
export type InboxChannel = 'web_chat' | 'order' | 'email';
export const INBOX_CHANNELS: readonly InboxChannel[] = ['web_chat', 'order', 'email'];
export const INBOX_CHANNEL_LABELS: Record<InboxChannel, string> = { web_chat: 'Website chat', order: 'Order message', email: 'Email' };
/** "Connect a channel" placeholders only (8.8f). */
export type InboxExternalChannel = 'messenger' | 'whatsapp' | 'instagram';
export const INBOX_EXTERNAL_CHANNELS: readonly InboxExternalChannel[] = ['messenger', 'whatsapp', 'instagram'];
export type InboxStatus = 'open' | 'pending' | 'closed';
export const INBOX_STATUSES: readonly InboxStatus[] = ['open', 'pending', 'closed'];
/**
 * How the shopper was identified (P88E-10, P88E-14): `verified_phone` (widget SMS code), `order_access` (order page),
 * `email` (SPF/DKIM pass), `email_unverified`, `unverified` (widget when the code SMS could not be sent — never linked
 * to a customer, never texted).
 */
export type InboxIdentity = 'verified_phone' | 'order_access' | 'email' | 'email_unverified' | 'unverified';
export const INBOX_IDENTITY_LABELS: Record<InboxIdentity, string> = {
  verified_phone: 'Verified phone', order_access: 'Order access', email: 'Email (verified)',
  email_unverified: 'Email (sender not verified)', unverified: 'Number not verified',
};
export type InboxMessageKind = 'customer' | 'reply' | 'note' | 'system';
export type InboxSystemEvent =
  | 'assigned' | 'unassigned' | 'pending' | 'closed' | 'reopened' | 'order_linked' | 'order_unlinked' | 'blocked' | 'unblocked';
/** Email replies only. */
export type InboxDeliveryStatus = 'queued' | 'sent' | 'failed';
/** Reply SMS (P88E-12): `pending` until the 2-minute job runs; `seen` = skipped because the shopper saw it. */
export type InboxSmsStatus = 'pending' | 'sent' | 'seen' | 'throttled' | 'no_credits' | 'failed' | 'not_applicable';
export type InboxScope = 'mine_unassigned' | 'mine' | 'unassigned' | 'all';
export type InboxReplyTime = 'minutes' | 'hour' | 'day';
export const INBOX_REPLY_TIME_LABELS: Record<InboxReplyTime, string> = {
  minutes: 'Replies in a few minutes', hour: 'Replies in about an hour', day: 'Replies within a day',
};
export const INBOX_LIMITS = {
  /** message body (members); shopper messages are capped at 2000 */
  body_max: 4000, shopper_body_max: 2000, attachments_per_message: 3, attachment_max_bytes: 5 * 1024 * 1024,
  saved_replies_max: 200, saved_reply_body_max: 1000, saved_reply_title_max: 60,
  list_per_page: 30, messages_per_page: 50, preview_max: 160, past_orders: 5,
  code_length: 6, code_ttl_minutes: 10, code_attempts: 5, code_resend_seconds: 60,
  reply_sms_delay_seconds: 120, reply_sms_throttle_minutes: 30, retention_months: 24,
} as const;
export const INBOX_ATTACHMENT_MIMES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
export type InboxAttachmentMime = (typeof INBOX_ATTACHMENT_MIMES)[number];
/** `[a-z0-9_-]{2,24}`, unique per store case-insensitively. */
export const INBOX_SHORTCUT_PATTERN = /^[a-z0-9_-]{2,24}$/;
/** Polling intervals in ms (§12); paused while the tab is hidden. */
export const INBOX_POLL_MS = {
  summary: 30_000, list: 15_000, thread: 5_000, widget_open: 5_000, widget_closed: 60_000, order_card: 10_000,
} as const;
export type InboxMergeTag =
  | 'customer_name' | 'shop_name' | 'order_number' | 'order_total' | 'order_due' | 'delivery_inside'
  | 'delivery_outside' | 'payment_link' | 'track_url';
export const INBOX_MERGE_TAGS: readonly InboxMergeTag[] = [
  'customer_name', 'shop_name', 'order_number', 'order_total', 'order_due', 'delivery_inside', 'delivery_outside',
  'payment_link', 'track_url',
];
export const INBOX_MERGE_TAG_LABELS: Record<InboxMergeTag, string> = {
  customer_name: 'Customer name', shop_name: 'Shop name', order_number: 'Order number', order_total: 'Order total',
  order_due: 'Cash to collect', delivery_inside: 'Delivery inside Dhaka', delivery_outside: 'Delivery outside Dhaka',
  payment_link: 'Payment link', track_url: 'Tracking page',
};

// ----- Shared shapes -----
export interface InboxContact {
  name: string;
  /** Full `8801…`-normalised number shown as local `01…` (members with inbox.manage); null for email-only */
  phone: string | null;
  email: string | null;
}
export interface InboxOrderRef { id: string; number: string }
export interface InboxAttachment {
  id: string; filename: string; mime: InboxAttachmentMime; size_bytes: number;
  kind: 'image' | 'pdf';
  /** images are re-encoded after upload; a link for a `processing` image answers 409 `inbox_attachment_processing` */
  status: 'processing' | 'ready';
}
/** Product card stored with the first website-chat message from a product page. */
export interface InboxProductContext {
  product_id: string; name: string; price_amount: number; currency: string; path: string; image_url: string | null;
}

// ----- Summary and list (§5) -----
export interface InboxSummary {
  /** P88E-9: not closed, not blocked, assigned to me or unassigned, with unread shopper messages */
  unread: number;
  open: number; pending: number; mine_open: number; unassigned_open: number;
  channels_enabled: { web_chat: boolean; order_messages: boolean; email: boolean };
}
export interface InboxConversationSummary {
  id: string; channel: InboxChannel; status: InboxStatus; identity: InboxIdentity;
  contact: InboxContact;
  order: InboxOrderRef | null;
  /** last shopper or reply text (≤ 160; notes never) */
  preview: string;
  last_message_at: string;
  assignee: UserRef | null;
  /** shopper messages after my last read, capped at 99 */
  unread_count: number;
  blocked: boolean;
}
export interface InboxListFilters {
  status?: InboxStatus;
  scope?: InboxScope;
  channel?: InboxChannel[];
  /** ≥ 2 chars: name, phone digits, email, order number */
  q?: string;
  cursor?: string;
}
export interface InboxListMeta extends CursorMeta { counts: Record<InboxStatus, number> }

// ----- Conversation detail and side panel (§6) -----
export interface InboxOrderCard {
  id: string; number: string; placed_at: string; status: OrderStatus; payment_status: PaymentStatus;
  payment_method: string;
  first_line: { name: string; variant: string | null; quantity: number; image_url: string | null } | null;
  extra_lines: number;
  paid_amount: number; due_amount: number; total_amount: number; currency: string;
}
export interface InboxPastOrder { id: string; number: string; placed_at: string; total_amount: number; currency: string; status: OrderStatus }
export interface InboxCustomerPanel {
  contact: InboxContact;
  /** null without `customers.view` or when no customer is linked */
  customer: {
    id: string; name: string; since: string; orders_count: number; phone: string | null; email: string | null;
    address: { district: string | null; thana: string | null; street: string | null } | null;
    risk: CustomerRisk;
  } | null;
  /** null without `orders.view` or when no order is linked */
  linked_order: InboxOrderCard | null;
  /** [] without `orders.view`; ≤ 5 newest excluding the linked order */
  past_orders: InboxPastOrder[];
}
export interface InboxConversationCapabilities {
  reply: boolean; assign: boolean;
  /** inbox.manage + orders.view, and channel ≠ order */
  link_order: boolean;
  /** inbox.manage + customers.delete */
  delete: boolean;
  view_customer: boolean; view_order: boolean;
}
export interface InboxConversation extends InboxConversationSummary {
  subject: string | null;
  context: InboxProductContext | null;
  /** storefront path where the chat started (no query) */
  source_path: string | null;
  started_at: string;
  /** seconds from the first shopper message to the first reply; null until replied */
  first_response_seconds: number | null;
  customer_seen_at: string | null;
  closed_at: string | null; closed_by: UserRef | null;
  customer: InboxCustomerPanel;
  can: InboxConversationCapabilities;
  revision: number;
}

// ----- Messages (§6.2) -----
export interface InboxMessage {
  id: string; kind: InboxMessageKind;
  /** null only for system rows */
  body: string | null;
  /** reply / note author; null for customer and system rows */
  author: UserRef | null;
  attachments: InboxAttachment[];
  system: { event: InboxSystemEvent; actor: UserRef | null; assignee: UserRef | null; order_number: string | null } | null;
  delivery_status: InboxDeliveryStatus | null;
  sms_status: InboxSmsStatus | null;
  /** reply rows: the shopper has seen it */
  seen: boolean;
  created_at: string;
}
export interface InboxMessagesQuery {
  /** polling: messages after this id, oldest first (≤ 100) */
  after?: string;
  /** history: the 50 before this id */
  before?: string;
}
export interface SendInboxMessageInput {
  kind: 'reply' | 'note';
  body: string;
  attachment_ids?: string[];
  /** uuid generated per composer send; a retry with the same id returns the stored message */
  client_id: string;
  saved_reply_id?: string | null;
}

// ----- Actions (§6.4) -----
export interface AssignInboxConversationInput { assignee_id: string | null; revision?: number }
export interface SetInboxStatusInput { status: InboxStatus; revision?: number }
export interface LinkInboxOrderInput { order_id: string | null }
export interface MarkInboxReadInput { last_read_message_id: string }
export interface InboxAssignee { user: UserRef; role_name: string; open_count: number; is_you: boolean }
export interface InboxAttachmentLink { url: string; expires_at: string }

// ----- Saved replies (§8) -----
export interface InboxSavedReply {
  id: string; title: string; shortcut: string; body: string; show_as_chip: boolean; position: number;
  attachment: InboxAttachment | null;
  use_count: number; last_used_at: string | null;
  updated_by: UserRef | null; updated_at: string; revision: number;
}
export interface InboxSavedReplyInput {
  title: string; shortcut: string; body: string; show_as_chip?: boolean;
  /** an uploaded inbox attachment id; null removes it */
  attachment_id?: string | null;
}
export interface UpdateInboxSavedReplyInput extends Partial<InboxSavedReplyInput> { revision: number }
export interface InboxSavedReplyFilters { q?: string; chip?: boolean; attachment?: boolean }
export interface InboxSavedReplyListMeta { counts: { all: number; chips: number; with_attachment: number } }
export interface InboxSavedReplyRender {
  body: string;
  /** a fresh copy of the saved reply's attachment, ready for `attachment_ids` */
  attachment: InboxAttachment | null;
  /** merge tags without a value, left in `body` as `{tag}`; Send is blocked until they are edited out */
  unresolved: InboxMergeTag[];
}

// ----- Channel settings (§4) -----
export interface InboxSettings {
  channels: {
    web_chat: { enabled: boolean; live_on: string | null };
    order_messages: { enabled: boolean };
    /** `available` false until the inbound mail driver and domain are configured (Q299) */
    email: { enabled: boolean; address: string | null; available: boolean };
  };
  widget: { reply_time: InboxReplyTime; hours: string | null; greeting: string | null };
  external_channels: { channel: InboxExternalChannel; status: 'coming_later' }[];
  revision: number;
  can: { edit: boolean };
}
export interface UpdateInboxSettingsInput {
  revision: number;
  web_chat_enabled?: boolean; order_messages_enabled?: boolean; email_enabled?: boolean;
  widget_reply_time?: InboxReplyTime; widget_hours?: string | null; widget_greeting?: string | null;
}

// ----- Storefront: widget and order messages (§9, §10) -----
export interface StorefrontInboxConfig {
  web_chat: { enabled: true; reply_time: InboxReplyTime; hours: string | null; greeting: string | null } | null;
  order_messages: boolean;
}
export type InboxWidgetSessionStatus = 'pending' | 'verified' | 'unverified';
export interface InboxWidgetSession {
  status: InboxWidgetSessionStatus; name: string;
  /** "017••••5678" */
  phone_masked: string;
  unread_count: number;
  /** seconds until a new code may be requested (pending only) */
  resend_after: number | null;
}
/** POST /storefront/inbox/sessions (multipart). `website` is the honeypot and must stay empty. */
export interface StartInboxWidgetInput {
  name: string; phone: string; message: string; client_id: string;
  file?: Blob; filename?: string;
  product_slug?: string | null; page_path?: string | null;
  website?: string;
}
export interface InboxWidgetStart {
  /** set once, server-side only → httpOnly cookie `sp_chat` */
  session_token: string;
  /** code_sent = message held until the code is entered; unverified = delivered without SMS (P88E-14) */
  status: 'code_sent' | 'unverified';
  phone_masked: string;
  resend_after: number | null;
}
export interface InboxWidgetVerifyResult { status: 'verified'; unread_count: number }
/** `error.details` of 422 `inbox_code_invalid`. */
export interface InboxCodeInvalidDetails { attempts_left: number }
/** What a shopper sees: their own messages and the shop's replies only (never notes or system rows). */
export interface InboxShopperMessage {
  id: string; from: 'customer' | 'shop';
  body: string | null;
  attachments: InboxAttachment[];
  /** shop rows: the shop name */
  author_name: string;
  /** shop rows: the shopper saw the reply; customer rows: a team member has read up to this message */
  seen: boolean;
  created_at: string;
}
export interface SendInboxShopperMessageInput { body: string; client_id: string; file?: Blob; filename?: string }
export interface StorefrontOrderMessagesAccess {
  enabled: true;
  /** server-side only (X-Order-Access); 12 h from track, 24 h from confirmation, 7 days from a magic link */
  access_token: string;
  unread_count: number;
  reply_time: InboxReplyTime;
}
export type InboxMagicLinkResult =
  | { kind: 'chat'; session_token: string }
  | { kind: 'order'; access_token: string; number: string };

// ----- Errors and audit (§13.3, §14.1) -----
export type InboxErrorCode =
  | 'inbox_assignee_invalid' | 'inbox_order_locked' | 'inbox_attachment_processing' | 'impersonation_attachment_hidden'
  | 'saved_reply_shortcut_taken' | 'saved_reply_limit_reached' | 'saved_reply_unknown_merge_tag'
  | 'inbox_unavailable' | 'inbox_session_invalid' | 'inbox_session_unverified' | 'inbox_code_invalid'
  | 'inbox_code_expired' | 'inbox_link_invalid' | 'order_access_invalid' | 'inbound_email_signature_invalid'
  | 'inbox_email_unavailable';
/** `error.details` of 422 `saved_reply_unknown_merge_tag`. */
export interface SavedReplyUnknownTagDetails { tags: string[] }
export type InboxAuditAction =
  | 'inbox.settings_updated' | 'inbox.email_address_rotated' | 'inbox_conversation.assigned'
  | 'inbox_conversation.blocked' | 'inbox_conversation.unblocked' | 'inbox_conversation.deleted'
  | 'inbox_saved_reply.created' | 'inbox_saved_reply.updated' | 'inbox_saved_reply.deleted';
export const INBOX_AUDIT_ACTIONS: readonly InboxAuditAction[] = [
  'inbox.settings_updated', 'inbox.email_address_rotated', 'inbox_conversation.assigned',
  'inbox_conversation.blocked', 'inbox_conversation.unblocked', 'inbox_conversation.deleted',
  'inbox_saved_reply.created', 'inbox_saved_reply.updated', 'inbox_saved_reply.deleted',
];

/** Result of a conditional GET (ETag / If-None-Match, P88E-17). */
export type Conditional<T> = { status: 'not_modified'; etag: string } | { status: 'ok'; data: T; etag: string | null };

// ---------- Help center: guides, feedback, support tickets (Phase 8.9c, PHASE-8-9C-CONTRACT §3–§12; openapi 1.26.0) ----------
/**
 * Platform-authored guides in English + বাংলা sharing one slug (P89C-2), served only when published (P89C-3) from a
 * published snapshot (P89C-4). Bodies are `HelpArticleDoc` JSON — never HTML or Markdown (P89C-5). Tickets are tenant
 * data (RLS) filed by members with `support.manage` (P89C-13) and worked by platform staff with `manage_support`.
 */

// ----- Guides: enums and constants -----
export type HelpLanguage = 'en' | 'bn';
export const HELP_LANGUAGES: readonly HelpLanguage[] = ['en', 'bn'];
export const HELP_LANGUAGE_LABELS: Record<HelpLanguage, string> = { en: 'English', bn: 'বাংলা' };
/** Search language chips Both / English / বাংলা. */
export type HelpSearchLanguage = 'both' | HelpLanguage;
export type HelpArticleStatus = 'draft' | 'published' | 'scheduled' | 'archived';
export const HELP_ARTICLE_STATUSES: readonly HelpArticleStatus[] = ['draft', 'published', 'scheduled', 'archived'];
/** Fixed icon set for topic cards (P89C-7); no uploaded icons or SVG. */
export type HelpCategoryIcon =
  | 'rocket' | 'box' | 'cart' | 'truck' | 'card' | 'palette' | 'megaphone' | 'globe' | 'users' | 'chart' | 'settings' | 'message';
export const HELP_CATEGORY_ICONS: readonly HelpCategoryIcon[] = [
  'rocket', 'box', 'cart', 'truck', 'card', 'palette', 'megaphone', 'globe', 'users', 'chart', 'settings', 'message',
];
/** "Was this helpful? → No" reasons (`2130:965`). */
export type HelpFeedbackReason = 'steps_mismatch' | 'hard_to_follow' | 'out_of_date' | 'not_my_question';
export const HELP_FEEDBACK_REASONS: readonly HelpFeedbackReason[] = ['steps_mismatch', 'hard_to_follow', 'out_of_date', 'not_my_question'];
export const HELP_FEEDBACK_REASON_LABELS: Record<HelpFeedbackReason, string> = {
  steps_mismatch: 'Steps didn’t match my screen', hard_to_follow: 'Hard to follow', out_of_date: 'Out of date', not_my_question: 'Not my question',
};
export const HELP_LIMITS = {
  title: 120, summary: 160, keywords: 12, keyword: 40, related: 5, blocks: 200, bodyBytes: 65_536, imageAlt: 200,
  slug: 80, categories: 30, categoryName: 60, categoryDescription: 160, feedbackNote: 500,
  searchMin: 2, searchMax: 100, searchPerPage: 20, imageBytes: 5 * 1024 * 1024,
  /** "n sellers found this helpful" is shown from this many yes votes (P89C-9). */
  helpfulCountMin: 3,
} as const;
export const HELP_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// ----- Article body (P89C-5): RichTextDoc + image + callout -----
export type HelpCalloutTone = 'info' | 'warning' | 'tip';
export interface HelpImageBlock { type: 'image'; attrs: { media_id: string; alt: string; caption?: string | null } }
export interface HelpCalloutBlock { type: 'callout'; attrs: { tone: HelpCalloutTone }; content: RichTextParagraph[] }
export type HelpArticleBlock = RichTextBlock | HelpImageBlock | HelpCalloutBlock;
export interface HelpArticleDoc { type: 'doc'; content: HelpArticleBlock[] }
/** Platform help image (P89C-6); `url` is the largest ready variant on the CDN. */
export interface HelpMediaRef {
  id: string; status: 'processing' | 'ready' | 'failed';
  url: string | null; width: number | null; height: number | null;
  /** `w640` / `w1024` / `w1600` → URL */
  variants: Partial<Record<'w640' | 'w1024' | 'w1600', string>>;
  alt: string | null;
}
/** On this page: H2/H3 anchors computed by the server (`{index}-{kebab text}`). */
export interface HelpTocEntry { id: string; text: string; level: 2 | 3 }

// ----- Merchant reads (§4–§6) -----
export interface HelpCategoryRef { id: string; slug: string; name: string }
export interface HelpCategory {
  id: string; slug: string; name: string; description: string | null; icon: HelpCategoryIcon;
  /** published articles */
  article_count: number;
  position: number;
}
export interface HelpArticleLink {
  id: string; slug: string; title: string; summary: string;
  /** language served for this link (English when বাংলা is missing) */
  language: HelpLanguage;
  category: HelpCategoryRef; read_minutes: number; updated_at: string;
}
export interface HelpHome {
  categories: HelpCategory[];
  total_articles: number;
  /** ≤ 8, most viewed in 7 days; hero chips use the first 4 (Q325) */
  popular: HelpArticleLink[];
  /** member holds `support.manage` (New ticket vs "Ask your shop owner") */
  can_contact_support: boolean;
}
export interface HelpCategoryPage { category: HelpCategory; articles: HelpArticleLink[] }
export interface HelpMyVote { helpful: boolean; reason: HelpFeedbackReason | null; note: string | null; updated_at: string }
export interface HelpArticle {
  id: string;
  /** canonical slug; differs from the requested one after a rename (replace the URL) */
  slug: string;
  language: HelpLanguage;
  requested_language: HelpLanguage;
  /** true = বাংলা requested but not published, English served with a note (P89C-2) */
  fallback: boolean;
  available_languages: HelpLanguage[];
  title: string; summary: string;
  body: HelpArticleDoc;
  toc: HelpTocEntry[];
  /** media_id → image */
  media: Record<string, HelpMediaRef>;
  category: HelpCategoryRef;
  read_minutes: number;
  /** published_at of the served translation */
  updated_at: string;
  helpful: { yes_count: number; my_vote: HelpMyVote | null };
  related: HelpArticleLink[];
}
export interface HelpFeedbackInput {
  helpful: boolean; language: HelpLanguage;
  /** only with helpful = false */
  reason?: HelpFeedbackReason | null;
  note?: string | null;
}
export interface HelpSearchFilters {
  q: string; language?: HelpSearchLanguage;
  /** category slug */
  category?: string;
  page?: number; per_page?: number;
}
export interface HelpSearchResult {
  article_id: string; slug: string; language: HelpLanguage; title: string;
  /** plain text ≤ 200 chars around the first hit; the UI bolds query terms (no HTML) */
  snippet: string;
  category: HelpCategoryRef; read_minutes: number;
}
export interface HelpSearchMeta extends PaginationMeta {
  query: string;
  counts_by_category: { category: HelpCategoryRef; count: number }[];
}

// ----- Support tickets (§8) -----
export type SupportTicketStatus = 'open' | 'awaiting_merchant' | 'awaiting_support' | 'resolved' | 'closed';
export const SUPPORT_TICKET_STATUSES: readonly SupportTicketStatus[] = ['open', 'awaiting_merchant', 'awaiting_support', 'resolved', 'closed'];
/** Merchant pill labels (§18). */
export const SUPPORT_TICKET_STATUS_LABELS: Record<SupportTicketStatus, string> = {
  open: 'Open', awaiting_merchant: 'Waiting on you', awaiting_support: 'Waiting on support', resolved: 'Solved', closed: 'Closed',
};
/** Merchant tabs: Open = open + awaiting_support, Waiting on you = awaiting_merchant, Solved = resolved + closed (P89C-16). */
export type SupportTicketTab = 'all' | 'open' | 'waiting_on_you' | 'solved';
export const SUPPORT_TICKET_TAB_STATUSES: Record<Exclude<SupportTicketTab, 'all'>, readonly SupportTicketStatus[]> = {
  open: ['open', 'awaiting_support'], waiting_on_you: ['awaiting_merchant'], solved: ['resolved', 'closed'],
};
export type SupportTicketPriority = 'low' | 'normal' | 'high' | 'urgent';
/** `low` is staff-only (P89C-14). */
export const SUPPORT_MERCHANT_PRIORITIES: readonly SupportTicketPriority[] = ['normal', 'high', 'urgent'];
export type SupportTicketCategory =
  | 'orders_payments' | 'shipping_couriers' | 'products_inventory' | 'storefront_domain' | 'billing_plan'
  | 'sms_marketing' | 'account_access' | 'bug' | 'other';
export const SUPPORT_TICKET_CATEGORIES: readonly SupportTicketCategory[] = [
  'orders_payments', 'shipping_couriers', 'products_inventory', 'storefront_domain', 'billing_plan', 'sms_marketing',
  'account_access', 'bug', 'other',
];
export const SUPPORT_TICKET_CATEGORY_LABELS: Record<SupportTicketCategory, string> = {
  orders_payments: 'Orders & payments', shipping_couriers: 'Shipping & couriers', products_inventory: 'Products & inventory',
  storefront_domain: 'Online store & domain', billing_plan: 'Billing & plan', sms_marketing: 'SMS & marketing',
  account_access: 'Account & access', bug: 'Something is broken', other: 'Something else',
};
export type SupportMessageKind = 'merchant' | 'staff' | 'note' | 'system';
export type SupportSystemEvent =
  | 'created' | 'assigned' | 'unassigned' | 'status_changed' | 'priority_changed' | 'category_changed' | 'reopened'
  | 'rated' | 'auto_closed';
export type SupportAttachmentMime = 'image/jpeg' | 'image/png' | 'application/pdf';
export const SUPPORT_ATTACHMENT_MIMES: readonly SupportAttachmentMime[] = ['image/jpeg', 'image/png', 'application/pdf'];
export const SUPPORT_LIMITS = {
  subjectMin: 5, subject: 150, descriptionMin: 20, body: 5000, attachmentsPerMessage: 5,
  attachmentBytes: 10 * 1024 * 1024, openTicketsPerTenant: 20, ratingComment: 500,
  /** days after resolve during which a rating can be given or changed */
  ratingWindowDays: 14,
  /** resolved → closed automatically */
  autoCloseDays: 7,
} as const;
/** `T-1001` (global sequence from 1001). */
export const supportTicketReference = (n: number): string => `T-${n}`;

export interface SupportAttachment {
  id: string; filename: string; mime: SupportAttachmentMime; size_bytes: number;
  kind: 'image' | 'pdf'; status: 'processing' | 'ready';
}
export interface SupportAttachmentLink { url: string; expires_at: string }
/** Merchant view of a person on the thread: staff shown as "{first name} · Store Plix". */
export interface SupportPerson { id: string | null; name: string; is_staff: boolean }
export interface SupportTicketOrderRef {
  /** null when the order was deleted (number kept) */
  id: string | null;
  number: string;
}
export interface SupportRating { rating: 1 | 2 | 3 | 4 | 5; comment: string | null; rated_at: string }
export interface SupportTicketSummary {
  id: string; number: number;
  /** `T-{number}` */
  reference: string;
  subject: string; category: SupportTicketCategory; priority: SupportTicketPriority; status: SupportTicketStatus;
  related_order: SupportTicketOrderRef | null;
  requester: UserRef | null;
  last_reply: { author: SupportPerson; at: string } | null;
  created_at: string; updated_at: string;
}
/** Merchant order card (only with `orders.view`). */
export interface SupportTicketOrderCard {
  id: string; number: string; status: OrderStatus; total_amount: number; currency: string; placed_at: string;
}
export interface SupportTicket extends SupportTicketSummary {
  /** first name only for merchants */
  assignee_name: string | null;
  order_card: SupportTicketOrderCard | null;
  shop: { name: string; domain: string | null };
  first_staff_reply_at: string | null;
  first_reply_seconds: number | null;
  resolved_at: string | null;
  resolution_seconds: number | null;
  closed_at: string | null;
  rating: SupportRating | null;
  /** every non-note attachment of the ticket (side panel Files) */
  files: SupportAttachment[];
  can: { reply: boolean; resolve: boolean; rate: boolean };
  revision: number;
}
export interface SupportTicketMessage {
  id: string;
  /** merchants never receive `note` */
  kind: Exclude<SupportMessageKind, 'note'>;
  body: string | null;
  author: SupportPerson | null;
  attachments: SupportAttachment[];
  system: { event: SupportSystemEvent; status?: SupportTicketStatus | null; actor_name?: string | null } | null;
  created_at: string;
}
export interface SupportTicketFilters { tab?: SupportTicketTab; q?: string; page?: number; per_page?: number }
export interface SupportTicketListMeta extends PaginationMeta {
  counts: Record<SupportTicketTab, number>;
  stats: {
    open: number; waiting_on_you: number; solved_this_month: number;
    /** 90 days; null without staff replies */
    avg_first_reply_seconds: number | null;
    csat_average: number | null; csat_count: number;
  };
}
export interface CreateSupportTicketInput {
  category: SupportTicketCategory; subject: string; description: string;
  priority?: Exclude<SupportTicketPriority, 'low'>;
  /** needs `orders.view` */
  order_id?: string | null;
  attachment_ids?: string[];
  /** uuid; a replay returns the stored ticket */
  client_id: string;
}
export interface ReplySupportTicketInput { body: string; attachment_ids?: string[]; client_id: string }
export interface RateSupportTicketInput { rating: 1 | 2 | 3 | 4 | 5; comment?: string | null }

// ----- Super admin: help content (§7) -----
export interface AdminHelpCategory {
  id: string; slug: string; name_en: string; name_bn: string | null;
  description_en: string | null; description_bn: string | null;
  icon: HelpCategoryIcon; position: number;
  article_counts: { published: number; total: number };
  updated_at: string; revision: number;
}
export interface AdminHelpCategoryInput {
  slug: string; name_en: string; name_bn?: string | null;
  description_en?: string | null; description_bn?: string | null; icon: HelpCategoryIcon;
}
export interface UpdateAdminHelpCategoryInput extends Partial<AdminHelpCategoryInput> { revision: number }
export interface HelpTranslationInput { title: string; summary: string; body: HelpArticleDoc; keywords: string[] }
export interface AdminHelpTranslation extends HelpTranslationInput {
  language: HelpLanguage;
  /** title, summary and ≥ 1 body block present */
  complete: boolean;
  /** a published snapshot exists */
  published: boolean;
  has_unpublished_changes: boolean;
  published_at: string | null;
  word_count: number; read_minutes: number;
}
export type AdminHelpLanguageState = 'missing' | 'draft' | 'published';
export interface AdminHelpFeedbackSummary {
  yes: number; no: number;
  /** last 30 days; null without votes */
  helpful_percent_30d: number | null;
  votes_30d: number;
  top_reasons: { reason: HelpFeedbackReason; count: number }[];
}
export interface AdminHelpArticleSummary {
  id: string; slug: string;
  /** English draft title */
  title: string;
  category: { id: string; name: string };
  languages: Record<HelpLanguage, AdminHelpLanguageState>;
  status: HelpArticleStatus; scheduled_at: string | null;
  has_unpublished_changes: boolean;
  helpful: { percent: number | null; votes: number };
  views_7d: number;
  updated_at: string; updated_by: UserRef | null;
}
export interface AdminHelpArticle {
  id: string; slug: string; status: HelpArticleStatus; scheduled_at: string | null;
  category_id: string;
  related_article_ids: string[];
  related: { id: string; slug: string; title: string; status: HelpArticleStatus }[];
  translations: { en: AdminHelpTranslation; bn: AdminHelpTranslation | null };
  media: Record<string, HelpMediaRef>;
  feedback: AdminHelpFeedbackSummary;
  views_7d: number;
  /** `/help/articles/{slug}` in the merchant app */
  merchant_path: string;
  first_published_at: string | null; last_published_at: string | null; last_published_by: UserRef | null;
  archived_at: string | null;
  created_at: string; updated_at: string; updated_by: UserRef | null;
  revision: number;
}
export type AdminHelpArticleTab = 'all' | 'published' | 'draft' | 'scheduled' | 'archived' | 'missing_bn';
export interface AdminHelpArticleFilters {
  tab?: AdminHelpArticleTab; q?: string;
  /** category id */
  category?: string;
  language?: HelpLanguage;
  sort?: 'updated' | 'title' | 'helpful' | 'views';
  page?: number; per_page?: number;
}
export interface AdminHelpArticleListMeta extends PaginationMeta {
  counts: Record<AdminHelpArticleTab, number>;
  stats: { published: number; drafts: number; missing_bn: number; helpful_percent_30d: number | null };
}
export interface CreateAdminHelpArticleInput { slug: string; category_id: string; title_en: string }
export interface UpdateAdminHelpArticleInput {
  revision: number;
  slug?: string; category_id?: string; related_article_ids?: string[];
  /** draft fields only; `bn: null` deletes the বাংলা draft */
  translations?: { en?: HelpTranslationInput; bn?: HelpTranslationInput | null };
}
export interface PublishAdminHelpArticleInput {
  revision: number;
  /** null/absent = publish now; a time ≥ now + 5 min schedules a not-yet-live article */
  scheduled_at?: string | null;
}
export interface AdminHelpFeedbackEntry {
  id: string; helpful: boolean; reason: HelpFeedbackReason | null; note: string | null; language: HelpLanguage;
  tenant: { id: string; name: string } | null;
  created_at: string; updated_at: string;
}
/** `error.details` of 422 `help_article_incomplete`. */
export interface HelpArticleIncompleteDetails { language: HelpLanguage; fields: ('title' | 'summary' | 'body')[] }
/** `error.details` of 422 `help_article_media_missing`. */
export interface HelpArticleMediaMissingDetails { media_ids: string[] }

// ----- Super admin: support queue (§9) -----
export interface AdminSupportShop {
  tenant_id: string; tenant_name: string; store_name: string | null; domain: string | null;
  plan: string | null; tenant_status: string;
}
/** Limited live order card (P89C-20); hidden (null) once the ticket is closed. No phone, email or street. */
export interface AdminSupportOrderCard {
  id: string; number: string; placed_at: string; status: OrderStatus;
  payment_status: string; payment_method: string | null;
  total_amount: number; paid_amount: number; due_amount: number; currency: string;
  items_count: number; first_item_name: string | null;
  courier: { provider: string; status: string | null } | null;
  customer: { first_name: string | null; district: string | null };
}
export interface AdminSupportTicketSummary {
  id: string; number: number; reference: string;
  subject: string; category: SupportTicketCategory; priority: SupportTicketPriority; status: SupportTicketStatus;
  shop: AdminSupportShop;
  requester: UserRef | null;
  assignee: UserRef | null;
  related_order: SupportTicketOrderRef | null;
  waiting_since: string | null;
  first_reply_seconds: number | null;
  last_message_at: string;
  last_reply: { author_name: string; is_staff: boolean; at: string } | null;
  messages_count: number;
  created_at: string;
}
export interface AdminSupportTicket extends AdminSupportTicketSummary {
  requester_email: string | null;
  order_card: AdminSupportOrderCard | null;
  first_staff_reply_at: string | null; last_staff_reply_at: string | null; last_merchant_reply_at: string | null;
  resolved_at: string | null; resolution_seconds: number | null; closed_at: string | null;
  reopened_count: number;
  rating: SupportRating | null;
  files: SupportAttachment[];
  can: { reply: boolean; assign: boolean; set_status: boolean };
  revision: number;
}
export interface AdminSupportMessage {
  id: string; kind: SupportMessageKind; body: string | null;
  author: { id: string; name: string; is_staff: boolean; platform_role: PlatformRole | null } | null;
  attachments: SupportAttachment[];
  system: { event: SupportSystemEvent; meta: Record<string, string | number | null> } | null;
  created_at: string;
}
export interface AdminSupportFilters {
  status?: SupportTicketStatus[];
  /** `me` | `unassigned` | staff user id */
  assignee?: string;
  priority?: SupportTicketPriority[]; category?: SupportTicketCategory[];
  q?: string;
  sort?: 'waiting' | 'newest' | 'updated' | 'priority';
  page?: number; per_page?: number;
}
export interface AdminSupportListMeta extends PaginationMeta {
  counts: Record<SupportTicketStatus | 'mine' | 'unassigned', number>;
  stats: { median_first_reply_seconds_7d: number | null; csat_average_30d: number | null; csat_count_30d: number };
}
export interface AdminSupportReplyInput {
  kind: 'reply' | 'note'; body: string; attachment_ids?: string[]; client_id: string;
  /** reply only; default `awaiting_merchant` */
  status?: 'awaiting_merchant' | 'awaiting_support' | 'resolved';
}
export interface AdminSupportAssignInput { assignee_id: string | null; revision?: number }
export interface AdminSupportStatusInput { status: SupportTicketStatus; revision?: number }
export interface UpdateAdminSupportTicketInput { priority?: SupportTicketPriority; category?: SupportTicketCategory; revision: number }
export interface AdminSupportAssignee { user: UserRef; platform_role: PlatformRole; open_count: number; is_you: boolean }

// ----- Errors and audit (§11.3, §12.1) -----
export type HelpErrorCode =
  | 'help_article_not_found' | 'help_category_not_found' | 'help_slug_taken' | 'help_category_slug_taken'
  | 'help_category_not_empty' | 'help_category_limit_reached' | 'help_article_incomplete' | 'help_article_media_missing';
export type SupportErrorCode =
  | 'support_ticket_closed' | 'support_ticket_limit_reached' | 'support_rating_unavailable' | 'support_assignee_invalid'
  | 'support_attachment_processing';
export type HelpAuditAction =
  | 'help_article.created' | 'help_article.published' | 'help_article.scheduled' | 'help_article.unpublished'
  | 'help_article.archived' | 'help_article.restored' | 'help_article.deleted' | 'help_article.schedule_failed'
  | 'help_category.created' | 'help_category.updated' | 'help_category.deleted';
export const HELP_AUDIT_ACTIONS: readonly HelpAuditAction[] = [
  'help_article.created', 'help_article.published', 'help_article.scheduled', 'help_article.unpublished',
  'help_article.archived', 'help_article.restored', 'help_article.deleted', 'help_article.schedule_failed',
  'help_category.created', 'help_category.updated', 'help_category.deleted',
];
export type SupportAuditAction =
  | 'support_ticket.created' | 'support_ticket.assigned' | 'support_ticket.status_changed' | 'support_ticket.order_viewed';
export const SUPPORT_AUDIT_ACTIONS: readonly SupportAuditAction[] = [
  'support_ticket.created', 'support_ticket.assigned', 'support_ticket.status_changed', 'support_ticket.order_viewed',
];

// ---------- Integrations: tracking, product feeds, Nagad, AI (Phase 8.9d, PHASE-8-9D-CONTRACT §3–§13; openapi 1.27.0) ----------
// Rule 7: pixels take IDs and tokens only; Storeplix renders the official base tags itself. Secrets are write-only.

// ----- Registry (§3.1, P89D-3) -----
export type TrackingProvider = 'meta_pixel' | 'ga4' | 'tiktok_pixel' | 'gtm_server';
export type FeedProvider = 'meta_catalog' | 'google_merchant';
export type AiIntegrationProvider = 'ai_writer' | 'ai_photos';
/** One `store_integrations` row per store and provider; used as the `{provider}` path segment as-is. */
export type IntegrationProvider = TrackingProvider | FeedProvider | AiIntegrationProvider;
export const TRACKING_PROVIDERS: readonly TrackingProvider[] = ['meta_pixel', 'ga4', 'tiktok_pixel', 'gtm_server'];
export const FEED_PROVIDERS: readonly FeedProvider[] = ['meta_catalog', 'google_merchant'];
export const AI_INTEGRATION_PROVIDERS: readonly AiIntegrationProvider[] = ['ai_writer', 'ai_photos'];
export const INTEGRATION_PROVIDERS: readonly IntegrationProvider[] = [...TRACKING_PROVIDERS, ...FEED_PROVIDERS, ...AI_INTEGRATION_PROVIDERS];
export type IntegrationKind = 'tracking' | 'feed' | 'ai';
export function integrationKind(p: IntegrationProvider): IntegrationKind {
  return (TRACKING_PROVIDERS as readonly string[]).includes(p) ? 'tracking' : (FEED_PROVIDERS as readonly string[]).includes(p) ? 'feed' : 'ai';
}
/**
 * `not_connected` = no row (presented). `setup_required` = OAuth done, account/catalog not chosen yet (feeds).
 * `needs_attention` = working but something needs the merchant (see `attention`). `error` = not working.
 * AI integrations use `connected` (On) / `disconnected` (Off).
 */
export type StoreIntegrationStatus = 'not_connected' | 'setup_required' | 'connected' | 'needs_attention' | 'error' | 'disconnected';
export type IntegrationAttentionReason =
  | 'token_invalid' | 'token_expiring' | 'token_expired' | 'setup_incomplete' | 'website_not_claimed'
  | 'store_not_live' | 'items_with_issues' | 'plan_required' | 'endpoint_unreachable' | 'delivery_failing';
export interface IntegrationAttention { reason: IntegrationAttentionReason; count: number | null; since: string }

// ----- Validated IDs (§4.2, P89D-6): anything else → 422 `integration_id_invalid` / `integration_code_pasted` -----
export const META_PIXEL_ID_PATTERN = /^\d{10,20}$/;
export const GA4_MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,12}$/;
export const TIKTOK_PIXEL_ID_PATTERN = /^[A-Z0-9]{20}$/;
export const GTM_CONTAINER_ID_PATTERN = /^GTM-[A-Z0-9]{4,10}$/;
export const GOOGLE_SITE_VERIFICATION_PATTERN = /^[A-Za-z0-9_-]{10,100}$/;
/** Pasted markup is refused with `integration_code_pasted` ("This looks like code. Paste only the …"). */
export const PASTED_CODE_PATTERN = /<\s*\/?\s*(script|noscript|img|iframe)\b|fbq\s*\(|gtag\s*\(|ttq\.|googletagmanager\.com\/gtm\.js|function\s*\(/i;
export function looksLikePastedCode(value: string): boolean { return PASTED_CODE_PATTERN.test(value); }

// ----- Canonical events and per-provider names (§5.1) -----
export type TrackingEventName = 'page_view' | 'view_item' | 'add_to_cart' | 'begin_checkout' | 'purchase' | 'refund';
export const BROWSER_TRACKING_EVENTS: readonly TrackingEventName[] = ['page_view', 'view_item', 'add_to_cart', 'begin_checkout'];
export const SERVER_ONLY_TRACKING_EVENTS: readonly TrackingEventName[] = ['purchase', 'refund'];
/** null = not sent to that provider (no standard event). */
export const TRACKING_EVENT_NAMES: Readonly<Record<TrackingProvider, Readonly<Record<TrackingEventName, string | null>>>> = {
  meta_pixel: { page_view: 'PageView', view_item: 'ViewContent', add_to_cart: 'AddToCart', begin_checkout: 'InitiateCheckout', purchase: 'Purchase', refund: null },
  ga4: { page_view: 'page_view', view_item: 'view_item', add_to_cart: 'add_to_cart', begin_checkout: 'begin_checkout', purchase: 'purchase', refund: 'refund' },
  tiktok_pixel: { page_view: 'Pageview', view_item: 'ViewContent', add_to_cart: 'AddToCart', begin_checkout: 'InitiateCheckout', purchase: 'CompletePayment', refund: null },
  gtm_server: { page_view: 'page_view', view_item: 'view_item', add_to_cart: 'add_to_cart', begin_checkout: 'begin_checkout', purchase: 'purchase', refund: 'refund' },
};
/** When the server-side purchase event is sent (P89D-11). Default `order_confirmed`. */
export type PurchaseTrigger = 'order_placed' | 'order_confirmed' | 'order_delivered';
export type TrackingChannel = 'browser' | 'server';
export type TrackingEventSource = 'browser_mirror' | 'order' | 'refund' | 'test';
export type TrackingEventStatus = 'pending' | 'retrying' | 'delivered' | 'failed' | 'skipped';
export type TrackingSkipReason = 'no_consent' | 'no_token' | 'disabled' | 'plan_required' | 'not_sent_to_provider';
export type TrackingErrorCode = 'auth' | 'rejected' | 'rate_limited' | 'provider_unavailable' | 'timeout' | 'endpoint_blocked';

// ----- Settings per provider (§4.3; camelCase never: JSON is snake_case) -----
interface TrackingCommonSettings {
  purchase_trigger: PurchaseTrigger;
  include_delivery_charge: boolean;
  /** P89D-14: the base tag and browser events wait for the shopper's Accept on the Storeplix consent bar. */
  wait_for_consent: boolean;
  /** P89D-13: hashed email/phone/name/city on server events. */
  send_customer_data: boolean;
}
export interface MetaPixelSettings extends TrackingCommonSettings {
  pixel_id: string;
  /** P89D-10: browser events also sent through the Conversions API with the same event_id (default true). */
  mirror_browser_events: boolean;
  /** `TEST12345`-style code from Events Manager; used only by Test & verify (§5.8). */
  test_event_code: string | null;
}
export interface Ga4Settings extends TrackingCommonSettings {
  measurement_id: string;
  send_refunds: boolean;
}
export interface TiktokPixelSettings extends TrackingCommonSettings {
  pixel_id: string;
  mirror_browser_events: boolean;
  test_event_code: string | null;
}
export interface GtmServerSettings {
  container_id: string;
  /** https only, port 443, public host (P89D-17); checked on save and pinned per send */
  tagging_server_url: string;
  /** events are forwarded as GA4 Measurement Protocol events for this stream */
  measurement_id: string;
  events: TrackingEventName[];
  send_customer_data: boolean;
  wait_for_consent: boolean;
  purchase_trigger: PurchaseTrigger;
  include_delivery_charge: boolean;
}
export type FeedInclude = 'all' | 'categories';
interface FeedCommonSettings {
  include: FeedInclude;
  /** when `include = 'categories'` (1–50 ids of this store) */
  category_ids: string[];
  hide_sold_out: boolean;
  use_sale_price: boolean;
}
export interface MetaCatalogSettings extends FeedCommonSettings {
  /** chosen after OAuth (§7.2); read-only afterwards except by reconnecting */
  business_id: string | null; business_name: string | null;
  catalog_id: string | null; catalog_name: string | null;
  /** used when a product has no brand; ≤ 70 chars; null = store name */
  default_brand: string | null;
}
export type FeedCondition = 'new' | 'used' | 'refurbished';
export interface GoogleMerchantSettings extends FeedCommonSettings {
  merchant_id: string | null; account_name: string | null;
  /** read-only: set by "Verify and claim website" */
  website_claimed: boolean;
  feed_language: 'bn' | 'en';
  condition: FeedCondition;
}
export type AiTone = 'friendly' | 'professional' | 'playful' | 'premium';
export type AiLength = 'short' | 'medium' | 'long';
export interface AiWriterSettings { default_language: 'bn' | 'en'; default_tone: AiTone; default_length: AiLength; use_product_image: boolean }
export type AiPhotoBackground = 'studio_white' | 'soft_grey' | 'warm_beige' | 'pastel_pink' | 'mint' | 'transparent';
export const AI_PHOTO_BACKGROUNDS: readonly AiPhotoBackground[] = ['studio_white', 'soft_grey', 'warm_beige', 'pastel_pink', 'mint', 'transparent'];
export interface AiPhotosSettings { default_background: AiPhotoBackground; /** fixed 30 (P89D-58); read-only */ keep_originals_days: number }
export interface IntegrationSettingsMap {
  meta_pixel: MetaPixelSettings; ga4: Ga4Settings; tiktok_pixel: TiktokPixelSettings; gtm_server: GtmServerSettings;
  meta_catalog: MetaCatalogSettings; google_merchant: GoogleMerchantSettings; ai_writer: AiWriterSettings; ai_photos: AiPhotosSettings;
}
/** Write-only secrets per provider (§4.4). OAuth tokens (feeds) are never typed by the merchant. */
export interface IntegrationCredentialsMap {
  meta_pixel: { access_token: string }; ga4: { api_secret: string }; tiktok_pixel: { access_token: string };
  gtm_server: Record<string, never>; meta_catalog: Record<string, never>; google_merchant: Record<string, never>;
  ai_writer: Record<string, never>; ai_photos: Record<string, never>;
}
/** `••••` + last 4 per stored secret field; never the secret. GA4 "Show" link → "Replace" (P89D-7). */
export type CredentialsHint = Record<string, string>;

// ----- Resources (§4.1) -----
export interface IntegrationCapabilities {
  manage: boolean; send_test: boolean; view_events: boolean; sync_now: boolean;
}
export interface IntegrationSummary {
  provider: IntegrationProvider; kind: IntegrationKind; status: StoreIntegrationStatus;
  /** one line under the name, e.g. "Pixel 1234…7890 · CAPI on", "1,204 of 1,240 products live" */
  summary: string | null;
  /** feature key needed by the plan, when the current plan lacks it (card shows "Upgrade") */
  plan_required: FeatureKey | null;
  attention: IntegrationAttention[];
}
export interface StoreIntegration<P extends IntegrationProvider = IntegrationProvider> {
  provider: P; kind: IntegrationKind; status: StoreIntegrationStatus;
  /** null while not_connected (defaults are in `defaults`) */
  settings: IntegrationSettingsMap[P] | null;
  defaults: IntegrationSettingsMap[P];
  credentials_hint: CredentialsHint;
  /** feeds: OAuth access expiry; null otherwise */
  token_expires_at: string | null;
  attention: IntegrationAttention[];
  last_verified_at: string | null; last_error_code: string | null;
  connected_by: UserRef | null; connected_at: string | null;
  plan_required: FeatureKey | null;
  can: IntegrationCapabilities;
  revision: number;
}
/** PUT connect / update (§4.2). `credentials` omitted or a field omitted = keep the stored one; `revision` required once a row exists. */
export interface SaveIntegrationInput<P extends IntegrationProvider = IntegrationProvider> {
  settings: IntegrationSettingsMap[P];
  credentials?: Partial<IntegrationCredentialsMap[P]>;
  revision?: number;
}
/** PATCH settings only (partial). */
export interface UpdateIntegrationSettingsInput<P extends IntegrationProvider = IntegrationProvider> {
  settings: Partial<IntegrationSettingsMap[P]>;
  revision: number;
}
/** Typed confirmation (Figma `2135:55831`); anything else → 422 `confirmation_mismatch`. */
export interface DisconnectIntegrationInput { confirm: 'DISCONNECT' }
export type IntegrationCheckState = 'ok' | 'warn' | 'fail' | 'skipped';
export interface IntegrationCheckRow { key: string; label: string; state: IntegrationCheckState; detail: string | null }
/** POST …/verify (§4.5): live checks with the provider; "Found · {name}" for a pixel. */
export interface IntegrationCheck {
  provider: IntegrationProvider; ok: boolean; checked_at: string;
  rows: IntegrationCheckRow[];
  /** e.g. the pixel's or catalog's display name when the provider reports it */
  found_name: string | null;
}

// ----- Tracking: events, log, stats, test (§5) -----
export interface TrackingTestEventInput { event?: TrackingEventName; /** overrides the saved test code */ test_event_code?: string | null }
export interface TrackingTestResult {
  event_id: string; event: TrackingEventName; delivered: boolean;
  http_status: number | null; error_code: TrackingErrorCode | null;
  /** provider message, redacted (no tokens), ≤ 200 chars */
  provider_message: string | null;
  /** GA4 validation server messages (debug endpoint) */
  validation_messages: string[];
}
/** Signed storefront link that turns on test mode for 30 minutes (Figma "Open shop in test mode ↗"). */
export interface TrackingTestMode { url: string; expires_at: string }
export interface TrackingEventLogEntry {
  id: string; event: TrackingEventName; provider_event_name: string | null;
  event_id: string; channel: TrackingChannel; source: TrackingEventSource; test: boolean;
  status: TrackingEventStatus; skip_reason: TrackingSkipReason | null;
  attempts: number; max_attempts: number; next_attempt_at: string | null;
  http_status: number | null; error_code: TrackingErrorCode | null;
  order: { id: string; number: string } | null;
  page_path: string | null;
  value_amount: number | null; currency: string | null;
  /** true when a browser and a server copy share this event_id (Test events "Deduplicated") */
  deduplicated: boolean;
  created_at: string; delivered_at: string | null;
}
export interface TrackingEventFilters {
  status?: TrackingEventStatus[]; event?: TrackingEventName[]; channel?: TrackingChannel; test?: boolean;
  /** ISO time; default now − 7 days; older than the retention → 422 */
  since?: string; cursor?: string;
}
export interface TrackingEventStatsRow {
  event: TrackingEventName; provider_event_name: string | null;
  browser: number; server_sent: number; server_failed: number; server_skipped: number;
  last_at: string | null;
}
export interface TrackingEventStats {
  provider: TrackingProvider; days: 7 | 30; from: string; to: string;
  rows: TrackingEventStatsRow[];
  totals: { browser: number; server_sent: number; server_failed: number; delivery_rate: number | null };
}

// ----- Tracking: storefront render data and beacon (§6) -----
export interface StorefrontTrackingConfig {
  meta_pixel_id: string | null;
  ga4_measurement_id: string | null;
  tiktok_pixel_id: string | null;
  /** true when any enabled pixel/forwarder waits for consent → show the Storeplix consent bar */
  wait_for_consent: boolean;
  /** post browser events to the storefront beacon (`/api/t`) — always true when this object is non-null */
  collect: boolean;
  currency: string;
  /** `google-site-verification` meta tag content written by Storeplix (§7.6); never merchant HTML */
  site_verification: { google: string | null };
}
/** Script hosts the storefront CSP must allow when the matching ID is set (SECURITY T47). */
export const TRACKING_SCRIPT_HOSTS = {
  meta_pixel: ['https://connect.facebook.net'],
  ga4: ['https://www.googletagmanager.com'],
  tiktok_pixel: ['https://analytics.tiktok.com'],
} as const;
export type TrackingConsent = 'granted' | 'denied' | 'not_required';
export interface TrackingBrowserContext {
  consent: TrackingConsent;
  /** first-party cookies set by the official tags on the store host, read server-side by the storefront */
  fbp?: string | null; fbc?: string | null; ttp?: string | null; ttclid?: string | null;
  ga_client_id?: string | null; ga_session_id?: string | null;
  user_agent?: string | null;
  /** signed test-mode token from the `sp_track_test` cookie (§5.8) */
  test_token?: string | null;
}
export interface TrackingBeaconEvent {
  /** ULID made in the browser; shared by the pixel call and the server copy (P89D-12) */
  event_id: string;
  name: Exclude<TrackingEventName, 'purchase' | 'refund'>;
  occurred_at: string;
  page_path: string;
  /** view_item / add_to_cart: resolved and priced by the API from the catalogue — browser amounts are ignored */
  variant_id?: string | null;
  product_id?: string | null;
  quantity?: number | null;
}
/** POST /storefront/tracking/events (server-to-server, ≤ 20 events). 202, nothing returned. */
export interface TrackingBeaconInput { events: TrackingBeaconEvent[]; context: TrackingBrowserContext }
/** CheckoutInput.tracking (§5.5). */
export type TrackingCheckoutContext = TrackingBrowserContext;
export const TRACKING_BEACON_MAX_EVENTS = 20;

// ----- Feeds (§7) -----
export interface IntegrationOauthStart { authorize_url: string; expires_at: string }
/** Merchant app return: `/integrations/{provider}?oauth=success|error&reason={code}` */
export type IntegrationOauthErrorReason = 'denied' | 'state_invalid' | 'exchange_failed' | 'missing_permission' | 'provider_unavailable';
export interface FeedAccountOption { id: string; name: string; /** Meta business for a catalog option */ parent_name: string | null; item_count: number | null }
/** PUT …/{provider}/account: choose the catalog / Merchant Center account after OAuth (`create_catalog` makes "Storeplix · {shop}"). */
export interface ChooseFeedAccountInput { account_id?: string | null; create_catalog?: boolean; parent_id?: string | null }
export type CatalogSyncKind = 'full' | 'delta' | 'manual';
export type CatalogSyncTrigger = 'schedule' | 'price_change' | 'stock_change' | 'product_change' | 'manual' | 'connect';
export type CatalogSyncStatus = 'running' | 'done' | 'partial' | 'failed';
export interface CatalogSyncRun {
  id: string; kind: CatalogSyncKind; trigger: CatalogSyncTrigger; status: CatalogSyncStatus;
  items_sent: number; items_failed: number; items_deleted: number;
  error_code: string | null; started_at: string; finished_at: string | null;
}
export type CatalogItemStatus = 'pending' | 'synced' | 'error' | 'excluded' | 'deleting';
export type CatalogReviewStatus = 'approved' | 'in_review' | 'limited' | 'disapproved';
export type CatalogExcludedReason = 'not_published' | 'no_image' | 'no_price' | 'sold_out_hidden' | 'category_filtered' | 'archived';
export interface CatalogItemIssue {
  code: string; severity: 'error' | 'warning';
  /** provider text, escaped and ≤ 300 chars */
  message: string;
  attribute: string | null;
  /** where to fix it in the dashboard */
  fix: 'product_editor' | 'feed_settings' | 'store_settings' | null;
}
export interface CatalogItem {
  id: string; product: { id: string; name: string; slug: string } | null;
  variant: { id: string; title: string; sku: string | null } | null;
  status: CatalogItemStatus; review_status: CatalogReviewStatus | null;
  excluded_reason: CatalogExcludedReason | null;
  issues: CatalogItemIssue[];
  last_synced_at: string | null;
}
export interface CatalogItemFilters { status?: CatalogItemStatus[]; review_status?: CatalogReviewStatus[]; has_issues?: boolean; q?: string; cursor?: string }
export interface CatalogItemListMeta extends CursorMeta {
  counts: { total: number; approved: number; in_review: number; with_issues: number; not_sent: number };
}
/** Grouped issues ("Products with issues" / "Product issues from Google"). */
export interface CatalogIssueGroup { code: string; message: string; severity: 'error' | 'warning'; impact: 'limited' | 'disapproved' | null; products: number; fix: CatalogItemIssue['fix'] }
export interface FeedOverview {
  provider: FeedProvider;
  counts: CatalogItemListMeta['counts'];
  issues: CatalogIssueGroup[];
  last_run: CatalogSyncRun | null;
  next_full_sync_at: string | null;
  /** last 30 days, when the provider reports it (Google free listings clicks); null otherwise */
  clicks_30d: number | null;
}

// ----- Nagad (§9) — types extend the Phase 5b gateway block above -----

// ----- AI credits and generations (§10–§12) -----
export type AiCreditSource = 'allowance' | 'bonus';
export type AiCreditLedgerType = 'consume' | 'refund' | 'admin_adjust';
/** Credits per job (config `ai.costs`; P89D-55). */
export const AI_CREDIT_COSTS = { product_description: 1, photo_edit: 2 } as const;
export interface AiCreditsSummary {
  /** this calendar month (store tz); null limit = unlimited (no plan has it today) */
  allowance: { limit: number | null; used: number; remaining: number | null; resets_at: string };
  /** never expires; granted by Store Plix staff */
  bonus: number;
  /** remaining allowance + bonus */
  available: number;
  costs: typeof AI_CREDIT_COSTS;
}
export interface AiCreditLedgerEntry {
  id: string; type: AiCreditLedgerType; source: AiCreditSource | null;
  /** signed: − consume, + refund / grant, − deduction */
  credits: number; bonus_after: number; period: string;
  generation: { id: string; kind: AiGenerationKind } | null;
  /** admin_adjust only (shown to the merchant) */
  reason: string | null;
  created_at: string;
}
export interface AiCreditLedgerFilters { type?: AiCreditLedgerType[]; cursor?: string }
export interface AdminAiCredits { tenant_id: string; credits: AiCreditsSummary; last_adjusted_at: string | null }
/** ± bonus credits, never 0, |credits| ≤ 100,000 (P89D-35); a deduction can't take bonus below 0 (422 `ai_credits_insufficient`). */
export interface AdminAiCreditAdjustInput { credits: number; reason: string }
export const AI_CREDIT_ADJUST_MAX = 100_000;
/** `error.details` of 402 `ai_credits_exhausted`. */
export interface AiCreditsExhaustedDetails { needed: number; available: number; resets_at: string }

export type AiGenerationKind = 'product_description' | 'photo_edit';
export type AiGenerationStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'applied' | 'undone';
export type AiErrorCode = 'ai_refused' | 'ai_unavailable' | 'ai_timeout' | 'ai_output_invalid' | 'image_unsupported' | 'provider_error';
export interface ProductDescriptionInput {
  /** existing product to read name/category/options/image from; or describe a new one with `name` */
  product_id?: string | null;
  name?: string | null;
  category?: string | null;
  /** merchant's points (materials, sizes, care); 0–10 × ≤ 200 chars */
  key_points?: string[];
  language?: 'bn' | 'en';
  tone?: AiTone;
  length?: AiLength;
  /** 1–3, default 2; one credit per request */
  variants?: number;
  use_product_image?: boolean;
}
export interface ProductDescriptionVariant {
  /** sanitized rich-text HTML built server-side from plain paragraphs + bullets (P89D-53) */
  description_html: string;
  paragraphs: string[]; highlights: string[];
  seo_title: string | null; meta_description: string | null;
}
export type PhotoEditOperation = 'remove_background' | 'replace_background';
export interface PhotoEditInput {
  /** a product image of this store (`media` purpose product) */
  media_id: string;
  product_id?: string | null;
  operation: PhotoEditOperation;
  /** required for replace_background; presets only — no free-text prompt (P89D-57) */
  background?: AiPhotoBackground | null;
}
export interface AiGeneration {
  id: string; kind: AiGenerationKind; status: AiGenerationStatus;
  product: { id: string; name: string } | null;
  credits: number; charged_from: AiCreditSource | null; refunded: boolean;
  input: ProductDescriptionInput | PhotoEditInput;
  /** product_description */
  variants: ProductDescriptionVariant[] | null;
  /** photo_edit */
  source_image: StorefrontMedia | null; result_image: StorefrontMedia | null;
  /** photo_edit: the provider flagged rough edges ("Check edges") */
  check_edges: boolean;
  error_code: AiErrorCode | null;
  requested_by: UserRef | null;
  created_at: string; finished_at: string | null; applied_at: string | null; undone_at: string | null;
  /** photo_edit: original kept until (undo possible) */
  original_kept_until: string | null;
}
export interface AiGenerationFilters { kind?: AiGenerationKind; status?: AiGenerationStatus[]; product_id?: string; cursor?: string }
/** POST …/photo-edits/{generation}/apply: replace `replace_image_id` (keeps its position) or append. */
export interface ApplyPhotoEditInput { product_id: string; replace_image_id?: string | null }
/** Poll every 1.5 s while queued/running (stop after 2 min). */
export const AI_GENERATION_POLL_MS = 1500;

// ----- Errors and audit (§13) -----
export type IntegrationErrorCode =
  | 'integration_id_invalid' | 'integration_code_pasted' | 'integration_credentials_invalid' | 'integration_not_connected'
  | 'integration_setup_required' | 'integration_endpoint_blocked' | 'confirmation_mismatch' | 'store_not_live'
  | 'feed_sync_in_progress' | 'oauth_state_invalid' | 'website_claim_failed' | 'tracking_test_failed'
  | 'ai_credits_exhausted' | 'ai_integration_off' | 'ai_generation_not_applicable' | 'ai_credits_insufficient'
  | 'gateway_refund_unsupported' | 'image_unsupported';
/** `error.details` of 422 `integration_code_pasted` / `integration_id_invalid`. */
export interface IntegrationFieldDetails { field: string }
export type IntegrationAuditAction =
  | 'integration.connected' | 'integration.updated' | 'integration.credentials_replaced' | 'integration.disconnected'
  | 'integration.oauth_connected' | 'integration.account_chosen' | 'integration.test_event_sent' | 'integration.test_mode_started'
  | 'integration.website_claimed' | 'integration.sync_requested' | 'integration.turned_on' | 'integration.turned_off'
  | 'ai.description_generated' | 'ai.photo_applied' | 'ai.photo_undone' | 'ai_credits.adjusted';
export const INTEGRATION_AUDIT_ACTIONS: readonly IntegrationAuditAction[] = [
  'integration.connected', 'integration.updated', 'integration.credentials_replaced', 'integration.disconnected',
  'integration.oauth_connected', 'integration.account_chosen', 'integration.test_event_sent', 'integration.test_mode_started',
  'integration.website_claimed', 'integration.sync_requested', 'integration.turned_on', 'integration.turned_off',
  'ai.description_generated', 'ai.photo_applied', 'ai.photo_undone', 'ai_credits.adjusted',
];

// =====================================================================================================================
// Phase 9a observability: health, alert rules, incidents, telemetry redaction (PHASE-9A-CONTRACT §4–§11, openapi 1.28.0)
// =====================================================================================================================

// ----- Components (§5) -----
export type HealthComponentStatus = 'operational' | 'degraded' | 'down' | 'unknown';
/** Worst-first order used for sorting and "worst wins" (unknown never wins over a known state, P9A-21). */
export const HEALTH_STATUS_ORDER: readonly HealthComponentStatus[] = ['down', 'degraded', 'operational', 'unknown'];
export type HealthComponentGroup = 'platform' | 'couriers' | 'payments' | 'messaging';
export const HEALTH_GROUP_LABELS: Record<HealthComponentGroup, string> = {
  platform: 'Platform services',
  couriers: 'Couriers',
  payments: 'Payment gateways',
  messaging: 'Messaging, feeds & services',
};
export type HealthRange = '24h' | '7d' | '30d';
export const HEALTH_RANGES: readonly HealthRange[] = ['24h', '7d', '30d'];
/** internal = actively checked every minute by `health:check`; provider = passive, from the platform's own calls (P9A-16). */
export type HealthComponentKind = 'internal' | 'provider';
export type InternalComponentKey =
  | 'api' | 'storefront' | 'merchant_dashboard' | 'scheduler' | 'postgres' | 'redis' | 'gotenberg' | 'object_storage'
  /** Phase 9b (PHASE-9B §5): shown only when `BACKUPS_MONITORED=true` (like gotenberg with its driver). */
  | 'backups';
export type ProviderComponentKey =
  | 'steadfast' | 'pathao' | 'redx' | 'bkash' | 'sslcommerz' | 'nagad'
  | 'sms' | 'email' | 'meta' | 'google_merchant' | 'cloudflare' | 'anthropic';
export type HealthComponentKey = InternalComponentKey | ProviderComponentKey;
export interface HealthComponentDefinition { key: HealthComponentKey; group: HealthComponentGroup; kind: HealthComponentKind; name: string }
/** §5.1 catalogue in page order (Figma 2149:10653). `gotenberg` is omitted by the API when the PDF driver is not Gotenberg. */
export const HEALTH_COMPONENTS: readonly HealthComponentDefinition[] = [
  { key: 'api', group: 'platform', kind: 'internal', name: 'API' },
  { key: 'storefront', group: 'platform', kind: 'internal', name: 'Storefront' },
  { key: 'merchant_dashboard', group: 'platform', kind: 'internal', name: 'Merchant dashboard' },
  { key: 'scheduler', group: 'platform', kind: 'internal', name: 'Scheduler' },
  { key: 'postgres', group: 'platform', kind: 'internal', name: 'PostgreSQL' },
  { key: 'redis', group: 'platform', kind: 'internal', name: 'Redis' },
  { key: 'gotenberg', group: 'platform', kind: 'internal', name: 'Gotenberg' },
  { key: 'object_storage', group: 'platform', kind: 'internal', name: 'Object storage' },
  { key: 'backups', group: 'platform', kind: 'internal', name: 'Backups' },
  { key: 'steadfast', group: 'couriers', kind: 'provider', name: 'Steadfast' },
  { key: 'pathao', group: 'couriers', kind: 'provider', name: 'Pathao' },
  { key: 'redx', group: 'couriers', kind: 'provider', name: 'RedX' },
  { key: 'bkash', group: 'payments', kind: 'provider', name: 'bKash' },
  { key: 'sslcommerz', group: 'payments', kind: 'provider', name: 'SSLCommerz' },
  { key: 'nagad', group: 'payments', kind: 'provider', name: 'Nagad' },
  { key: 'sms', group: 'messaging', kind: 'provider', name: 'SMS gateway' },
  { key: 'email', group: 'messaging', kind: 'provider', name: 'Email' },
  { key: 'meta', group: 'messaging', kind: 'provider', name: 'Meta CAPI & catalog' },
  { key: 'google_merchant', group: 'messaging', kind: 'provider', name: 'Google Merchant feed' },
  { key: 'cloudflare', group: 'messaging', kind: 'provider', name: 'Cloudflare for SaaS' },
  { key: 'anthropic', group: 'messaging', kind: 'provider', name: 'Anthropic AI' },
];

// ----- Queues (§5.4) -----
export type QueueName =
  | 'default' | 'media' | 'notifications' | 'sms' | 'webhooks' | 'webhooks-out' | 'tracking' | 'documents' | 'bulk'
  | 'campaigns' | 'automations' | 'domains' | 'billing' | 'feeds' | 'ai';
/** Figma 2149:11015 order. */
export const QUEUE_NAMES: readonly QueueName[] = [
  'default', 'media', 'notifications', 'sms', 'webhooks', 'webhooks-out', 'tracking', 'documents', 'bulk', 'campaigns',
  'automations', 'domains', 'billing', 'feeds', 'ai',
];
/** A queue as an incident / alert component: `queue:sms`. */
export type QueueComponentKey = `queue:${QueueName}`;
/** Anything an incident can name as affected (Open incident multi-select). */
export type MonitoredComponentKey = HealthComponentKey | QueueComponentKey;
/** ok < warn_seconds ≤ warn < threshold_seconds ≤ over_threshold (oldest ready job age). */
export type QueueState = 'ok' | 'warn' | 'over_threshold';
export interface QueueHealth {
  name: QueueName;
  description: string;
  /** Ready jobs (delayed jobs not counted). */
  jobs: number;
  /** null = empty queue. */
  oldest_job_age_seconds: number | null;
  state: QueueState;
  failed_jobs_24h: number;
}
export interface QueueHealthBlock {
  threshold_seconds: number;
  warn_seconds: number;
  over_threshold_count: number;
  failed_jobs_24h: number;
  checked_at: string | null;
  queues: QueueHealth[];
}

// ----- Cards (§5.2) -----
export type HealthMetricUnit = 'ms' | 'percent' | 'per_min' | 'count' | 'seconds_ago';
export type HealthMetricTone = 'default' | 'warning' | 'danger';
/** One label + value row of a card; the UI formats `value` by `unit` (null → "—"). */
export interface HealthMetric { key: string; label: string; value: number | null; unit: HealthMetricUnit; tone: HealthMetricTone }
/** One sparkline point: worst status and the primary metric (p95 ms; null = no data) of its slice of the range. */
export interface HealthSparkPoint { at: string; status: HealthComponentStatus; value: number | null }
export interface HealthComponent {
  key: HealthComponentKey;
  name: string;
  group: HealthComponentGroup;
  kind: HealthComponentKind;
  subtitle: string;
  status: HealthComponentStatus;
  /** Short cause when not operational ("p95 2.4 s", "No calls in 30 min"); null when operational. */
  status_reason: string | null;
  /** Up (operational + degraded) share of known 5-minute samples in the range; null = no data. One decimal. */
  uptime_percent: number | null;
  /** 24 points across the selected range. */
  sparkline: HealthSparkPoint[];
  /** 2–3 rows chosen per component (§5.2). */
  metrics: HealthMetric[];
  last_checked_at: string | null;
  open_incident_id: string | null;
  /** Providers only: platform-wide count of shops with this provider connected (cached 5 min, P9A-29). */
  merchants_connected: number | null;
  /** Phase 9b: only on the `backups` card (Figma 2157:12177 big value "PITR window" + drill result). */
  backup?: BackupCardExtras | null;
}
export interface HealthComponentGroupBlock { key: HealthComponentGroup; name: string; components: HealthComponent[] }

// ----- Summary (§5.3): sidebar status line, banner, dashboard card -----
export interface HealthStatusCounts { operational: number; degraded: number; down: number; unknown: number }
export interface HealthWorstComponent { key: MonitoredComponentKey; name: string; status: HealthComponentStatus; reason: string | null }
/** Dashboard card row (Figma 2154:11511): non-operational first, then platform services, then providers; ≤ 6. */
export interface HealthSummaryRow {
  key: HealthComponentKey;
  name: string;
  group: HealthComponentGroup;
  status: HealthComponentStatus;
  uptime_percent_24h: number | null;
  reason: string | null;
}
export interface HealthSummary {
  /** Worst known component state; `unknown` when no check has run or the data is stale (P9A-21). */
  overall_status: HealthComponentStatus;
  counts: HealthStatusCounts;
  /** Non-operational components, worst first (≤ 3). */
  worst: HealthWorstComponent[];
  open_incidents_count: number;
  /** The newest open incident touching a worst component ("View incident"); null = none. */
  linked_incident_id: string | null;
  checked_at: string | null;
  /** Latest `health:check` run older than 3 minutes. */
  stale: boolean;
  highlights: HealthSummaryRow[];
}
/** Sidebar status line text (Figma 2154:11498). */
export function healthStatusLine(summary: Pick<HealthSummary, 'overall_status' | 'counts' | 'stale'> | null | undefined): string {
  if (!summary || summary.stale || summary.overall_status === 'unknown') return 'Production · status unknown';
  if (summary.counts.down > 0) return `Production · ${summary.counts.down} down`;
  if (summary.counts.degraded > 0) return `Production · ${summary.counts.degraded} degraded`;
  return 'Production · all systems normal';
}

// ----- Alert rules (§6, read-only) -----
export type AlertRuleKey =
  | 'api_5xx_rate' | 'api_p95_latency' | 'queue_wait' | 'db_cpu' | 'redis_memory' | 'scheduler_heartbeat' | 'provider_down'
  /** Phase 9b (PHASE-9B §6), component `backups`. */
  | 'backup_stale' | 'wal_archive_stale' | 'restore_drill_overdue'
  /** Phase 9d-B (PHASE-9D P9D-23): `audit_chain_broken` sev1 on `postgres`, `audit_seal_stale` sev2 on `scheduler`. */
  | 'audit_chain_broken' | 'audit_seal_stale';
export const ALERT_RULE_KEYS: readonly AlertRuleKey[] = [
  'api_5xx_rate', 'api_p95_latency', 'queue_wait', 'db_cpu', 'redis_memory', 'scheduler_heartbeat', 'provider_down',
  'backup_stale', 'wal_archive_stale', 'restore_drill_overdue',
  'audit_chain_broken', 'audit_seal_stale',
];
/** Phase 9b: the three backup rules (all on component `backups`; `no_data` while backups are not monitored). */
export const BACKUP_ALERT_RULE_KEYS: readonly AlertRuleKey[] = ['backup_stale', 'wal_archive_stale', 'restore_drill_overdue'];
/** no_data = the rule's input is not available (e.g. `db_cpu` without OBSERVABILITY_PROMETHEUS_URL). */
export type AlertRuleState = 'ok' | 'firing' | 'no_data';
export interface AlertRule {
  key: AlertRuleKey;
  name: string;
  /** Human text from config, e.g. "5xx > 1 % of requests over 5 min". */
  condition: string;
  state: AlertRuleState;
  firing_components: { key: MonitoredComponentKey; name: string }[];
  /** When the current state began. */
  since: string | null;
}

// ----- Incidents (§7) -----
export type IncidentSeverity = 'sev1' | 'sev2' | 'sev3';
export const INCIDENT_SEVERITIES: readonly IncidentSeverity[] = ['sev1', 'sev2', 'sev3'];
export const INCIDENT_SEVERITY_LABELS: Record<IncidentSeverity, string> = {
  sev1: 'SEV-1 Major',
  sev2: 'SEV-2 Partial',
  sev3: 'SEV-3 Minor',
};
export type IncidentStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';
export const INCIDENT_STATUSES: readonly IncidentStatus[] = ['investigating', 'identified', 'monitoring', 'resolved'];
export type IncidentOpenStatus = Exclude<IncidentStatus, 'resolved'>;
export type IncidentCause = 'provider' | 'code_or_deploy' | 'infrastructure' | 'unknown';
export const INCIDENT_CAUSE_LABELS: Record<IncidentCause, string> = {
  provider: 'Provider issue',
  code_or_deploy: 'Our code or deploy',
  infrastructure: 'Infrastructure',
  unknown: 'Unknown',
};
export type IncidentSource = 'manual' | 'alert';
export type IncidentTab = 'all' | 'ongoing' | 'resolved';
/** INC-0042 (4-digit zero pad; grows past 9999). */
export function incidentReference(number: number): string {
  return `INC-${String(number).padStart(4, '0')}`;
}
export const INCIDENT_LIMITS = { titleMin: 5, titleMax: 120, bodyMin: 10, bodyMax: 5000, noteMin: 1, componentsMax: 20 } as const;
export interface IncidentComponentRef { key: MonitoredComponentKey; name: string; status: HealthComponentStatus }
export interface IncidentSummary {
  id: string;
  number: number;
  reference: string;
  title: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  source: IncidentSource;
  /** Set when source = alert. */
  alert_rule: { key: AlertRuleKey; name: string; component: MonitoredComponentKey } | null;
  components: IncidentComponentRef[];
  owner: UserRef | null;
  started_at: string;
  resolved_at: string | null;
  /** (impact_ended_at ?? resolved_at ?? now) − started_at. */
  duration_seconds: number;
  /** Body of the newest update or status change (not notes), ≤ 160 chars. */
  last_update: string | null;
  last_update_at: string | null;
}
export interface IncidentStep {
  status: IncidentStatus;
  /** null = not reached (or skipped). */
  reached_at: string | null;
  /** null with reached_at = System. */
  by: UserRef | null;
}
export type IncidentUpdateKind = 'status_change' | 'update' | 'note';
export interface IncidentUpdate {
  id: string;
  kind: IncidentUpdateKind;
  /** The status this entry set (status_change) or the status at the time (update, note). */
  status: IncidentStatus;
  body: string;
  /** null = System (alert evaluator). */
  author: (UserRef & { platform_role: PlatformRole }) | null;
  created_at: string;
}
export interface Incident extends IncidentSummary {
  opened_by: UserRef | null;
  identified_at: string | null;
  monitoring_at: string | null;
  impact_ended_at: string | null;
  cause: IncidentCause | null;
  resolution_summary: string | null;
  /** Alert-sourced only: when the rule last cleared (null while firing). */
  alert_cleared_at: string | null;
  time_to_identify_seconds: number | null;
  steps: IncidentStep[];
  /** Oldest first. */
  updates: IncidentUpdate[];
  revision: number;
  can: { update: boolean; resolve: boolean; note: boolean; edit: boolean };
}
export interface IncidentFilters { tab?: IncidentTab; severity?: IncidentSeverity; cursor?: string; per_page?: number }
export interface IncidentListStats {
  ongoing: number;
  incidents_30d: number;
  incidents_30d_by_severity: Record<IncidentSeverity, number>;
  mean_time_to_resolve_seconds_30d: number | null;
  uptime_percent_30d: number | null;
}
export interface IncidentListMeta extends CursorMeta {
  counts: Record<IncidentTab, number>;
  severity_counts: Record<IncidentSeverity, number>;
  stats: IncidentListStats;
}
export interface IncidentMetricPoint { at: string; error_rate_percent: number | null; p95_ms: number | null }
/** Detail tiles + charts (Figma 2151:11660, 2151:11689): 5-minute points, 6 h ending at resolve + 30 min or now. */
export interface IncidentMetrics {
  component: { key: MonitoredComponentKey; name: string } | null;
  from: string;
  to: string;
  started_at: string;
  points: IncidentMetricPoint[];
  current_p95_ms: number | null;
  /** Median p95 of the 7 days before the incident. */
  normal_p95_ms: number | null;
  current_error_rate_percent: number | null;
  p95_threshold_ms: number | null;
  error_rate_threshold_percent: number | null;
}
export interface OpenIncidentInput {
  title: string;
  severity: IncidentSeverity;
  components: MonitoredComponentKey[];
  status: 'investigating' | 'identified';
  body: string;
}
/** Edit details (same dialog without status and first update). Omitted fields stay. */
export interface UpdateIncidentInput {
  revision: number;
  title?: string;
  severity?: IncidentSeverity;
  components?: MonitoredComponentKey[];
  /** Active staff holding `manage_incidents`; null = no owner. */
  owner_id?: string | null;
}
/** `status: null` = "Keep as {current}". */
export interface PostIncidentUpdateInput { revision: number; status: IncidentOpenStatus | null; body: string }
export interface AddIncidentNoteInput { body: string }
export interface ResolveIncidentInput { revision: number; impact_ended_at: string; cause: IncidentCause; summary: string }
export interface IncidentOwnerOption { user: UserRef; platform_role: PlatformRole; is_you: boolean }

// ----- Overview (§5.5) -----
export interface HealthIncidentStats {
  incidents_7d: number;
  mean_time_to_resolve_seconds_7d: number | null;
  platform_uptime_percent_30d: number | null;
}
export interface HealthLinks { sentry_url: string | null; grafana_url: string | null }
export interface HealthOverview {
  range: HealthRange;
  summary: HealthSummary;
  groups: HealthComponentGroupBlock[];
  queues: QueueHealthBlock;
  alert_rules: AlertRule[];
  /** Last 7 days, newest first (≤ 10). */
  recent_incidents: IncidentSummary[];
  incident_stats: HealthIncidentStats;
  links: HealthLinks;
}

// ----- Errors and audit (§10) -----
export type ObservabilityErrorCode = 'incident_conflict' | 'incident_resolved' | 'incident_owner_invalid' | 'not_ready';
export type IncidentAuditAction =
  | 'incident.opened' | 'incident.details_updated' | 'incident.update_posted' | 'incident.note_added' | 'incident.resolved';
export const INCIDENT_AUDIT_ACTIONS: readonly IncidentAuditAction[] = [
  'incident.opened', 'incident.details_updated', 'incident.update_posted', 'incident.note_added', 'incident.resolved',
];

// ----- Request ids and telemetry redaction (§3, P9A-4–P9A-9) -----
export const REQUEST_ID_HEADER = 'X-Request-Id';
/** Accepted inbound request ids; anything else is replaced by a fresh ULID. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;
/** Keys (lower-cased, `-` → `_`) whose values never reach a log line, Sentry event or trace (P9A-8). */
export const OBSERVABILITY_REDACT_KEYS: readonly string[] = [
  'password', 'password_confirmation', 'current_password', 'new_password', 'token', 'access_token', 'refresh_token',
  'id_token', 'api_key', 'api_secret', 'secret', 'client_secret', 'app_key', 'app_secret', 'authorization', 'cookie',
  'set_cookie', 'x_storefront_key', 'x_xsrf_token', 'x_csrf_token', 'credentials', 'private_key',
  'merchant_private_key', 'store_password', 'signature', 'otp', 'otp_code', 'verification_code', 'totp', 'totp_code',
  'recovery_code', 'code_verifier', 'pin', 'wallet_pin', 'card_number', 'pan', 'cvv', 'cvc', 'dsn', 'metrics_token',
];
/** Key suffixes that are also redacted (`webhook_secret`, `smtp_password`, `sp_session_token` …). */
export const OBSERVABILITY_REDACT_SUFFIXES: readonly string[] = ['_token', '_secret', '_password', '_private_key', '_api_key'];
/** Keys whose values are phone numbers: every run of ≥ 7 digits keeps only its first 3 and last 2 digits. */
export const OBSERVABILITY_PHONE_KEYS: readonly string[] = ['phone', 'mobile', 'msisdn', 'phone_number', 'customer_phone', 'recipient_phone'];
export const REDACTED = '[redacted]';

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/-/g, '_');
}
export function isRedactedKey(key: string): boolean {
  const k = normalizeKey(key);
  return OBSERVABILITY_REDACT_KEYS.includes(k) || OBSERVABILITY_REDACT_SUFFIXES.some((s) => k.endsWith(s));
}
function maskDigits(run: string): string {
  return run.length < 7 ? run : `${run.slice(0, 3)}${'*'.repeat(run.length - 5)}${run.slice(-2)}`;
}
/** Bangladeshi mobiles anywhere in a string: `01712345678` → `017******78`, `+8801712345678` → `+88017******78`. */
export function maskPhones(text: string): string {
  return text.replace(/(?<!\d)(\+?88)?(01[3-9]\d{8})(?!\d)/g, (_m, cc: string | undefined, num: string) => `${cc ?? ''}${maskDigits(num)}`);
}
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}
/**
 * Value patterns redacted inside any string: bearer tokens, Sanctum tokens, sp_live_ keys, JWTs, secret URL params, card
 * numbers (13–19 digits starting 2–6 that pass Luhn, so epoch-millisecond timestamps survive) and BD mobiles (masked).
 */
export function redactText(text: string): string {
  return maskPhones(
    text
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
      .replace(/\b\d+\|[A-Za-z0-9]{40,}\b/g, REDACTED)
      .replace(/\bsp_(live|test)_[A-Za-z0-9]{16,}\b/g, REDACTED)
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED)
      .replace(/([?&](?:token|access_token|key|signature|code|otp|password|secret)=)[^&#\s"']+/gi, `$1${REDACTED}`)
      .replace(/(?<!\d)[2-6](?:[ -]?\d){12,18}(?!\d)/g, (m) => (luhn(m.replace(/[ -]/g, '')) ? REDACTED : m)),
  );
}
/**
 * Deep copy with secrets removed (P9A-8): redacted keys → `[redacted]`, phone keys digit-masked, every string through
 * `redactText`. Depth > 8 → `[truncated]`. Used by SPA/storefront Sentry `beforeSend` and the storefront logger; the API
 * has the same rules in `App\Support\Observability\Redactor`.
 */
export function redactForTelemetry<T>(value: T, depth = 0): T {
  if (depth > 8) return '[truncated]' as unknown as T;
  if (typeof value === 'string') return redactText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactForTelemetry(v, depth + 1)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isRedactedKey(k)) out[k] = REDACTED;
      else if (OBSERVABILITY_PHONE_KEYS.includes(normalizeKey(k)) && (typeof v === 'string' || typeof v === 'number')) {
        out[k] = String(v).replace(/\d{7,}/g, maskDigits);
      } else out[k] = redactForTelemetry(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

// =====================================================================================================================
// Phase 9b backups: PITR, restore drills, backup host reports (PHASE-9B-CONTRACT §4–§12, openapi 1.29.0)
// Field names follow the FIGMA-INDEX "Phase 9b — Backups (super admin)" fields list (section 2157:11252).
// =====================================================================================================================

/** Extra values on the `backups` health card (in place of uptime). */
export interface BackupCardExtras {
  /** Recoverable window in days (one decimal); null = unknown. */
  recovery_window_days: number | null;
  last_drill_result: RestoreDrillResult | null;
}

/** pgbackrest = self-run Postgres 16 with pgBackRest (default, Q410); managed = provider PITR (only drills are reported). */
export type BackupMode = 'pgbackrest' | 'managed';

// ----- Backup runs (pgBackRest) -----
/** full / differential = base backups (no differential on Sundays); expire = explicit retention pass (frees space);
 *  archive_check = `pgbackrest check` (WAL push round trip). */
export type BackupRunKind = 'full' | 'differential' | 'expire' | 'archive_check';
export const BACKUP_RUN_KINDS: readonly BackupRunKind[] = ['full', 'differential', 'expire', 'archive_check'];
export const BACKUP_RUN_KIND_LABELS: Record<BackupRunKind, string> = {
  full: 'Full',
  differential: 'Differential',
  expire: 'Expire',
  archive_check: 'Archive check',
};
/** Runs are reported when they finish, so there is no `running` state. */
export type BackupRunStatus = 'succeeded' | 'failed';
export interface BackupRun {
  id: string;
  kind: BackupRunKind;
  /** pgBackRest backup label (`20261129-200001F`, `20261129-200001F_20261130-200002D`); null for expire / archive_check. */
  label: string | null;
  /** Fixed text for runs without a label ("Expired backups older than 14 days", "WAL archive round trip"). */
  description: string | null;
  started_at: string;
  finished_at: string;
  duration_seconds: number;
  /** Bytes the run added to the repository (backups); negative = bytes freed (expire); null = none ("—"). */
  size_bytes: number | null;
  status: BackupRunStatus;
  /** Short, redacted, plain text (≤ 200 chars); null on success. */
  error: string | null;
}
/** Last full / last differential (summary tiles). */
export interface BackupRef {
  id: string;
  label: string | null;
  started_at: string;
  finished_at: string;
  duration_seconds: number;
  size_bytes: number | null;
}
export interface BackupRunFilters { kind?: BackupRunKind; status?: BackupRunStatus; cursor?: string; per_page?: number }
export interface BackupRunListMeta extends CursorMeta {
  /** Runs in the current filter (for "Showing n of N"). */
  total: number;
}

// ----- Restore drills -----
export type RestoreDrillResult = 'passed' | 'failed';
/** The drill checks (Figma 2159:12614), in display order. `api_boots` and `within_rto` come from the drill script /
 *  the API; the rest from `php artisan backups:verify-restore` (P9B-16). */
export type RestoreDrillCheckKey =
  | 'migrations_current' | 'rls_enabled' | 'roles_present' | 'row_counts_sane' | 'latest_row_before_target'
  | 'tenant_reads_isolated' | 'foreign_keys_valid' | 'sequences_ahead' | 'extensions_present' | 'media_references_resolve'
  | 'api_boots' | 'within_rto';
export const RESTORE_DRILL_CHECK_KEYS: readonly RestoreDrillCheckKey[] = [
  'migrations_current', 'rls_enabled', 'roles_present', 'row_counts_sane', 'latest_row_before_target',
  'tenant_reads_isolated', 'foreign_keys_valid', 'sequences_ahead', 'extensions_present', 'media_references_resolve',
  'api_boots', 'within_rto',
];
/** P9B-15 (QA re-gate A5): checks a drill reported `passed` must contain, or the API stores it `failed` (still 201) and
 *  logs `backup.drill_incomplete`. Every key but `media_references_resolve` (optional: omitted without storage
 *  credentials, must pass when present) and `within_rto` (added by the API). Mirrors `RestoreDrill::MANDATORY_CHECKS`. */
export const MANDATORY_RESTORE_DRILL_CHECK_KEYS: readonly RestoreDrillCheckKey[] = [
  'migrations_current', 'rls_enabled', 'roles_present', 'row_counts_sane', 'latest_row_before_target',
  'tenant_reads_isolated', 'foreign_keys_valid', 'sequences_ahead', 'extensions_present', 'api_boots',
];
export const RESTORE_DRILL_CHECK_LABELS: Record<RestoreDrillCheckKey, string> = {
  migrations_current: 'Migrations current',
  rls_enabled: 'RLS enabled on all RLS tables',
  roles_present: 'DB roles present',
  row_counts_sane: 'Row counts sane',
  latest_row_before_target: 'Latest order ≤ target time',
  tenant_reads_isolated: 'Tenant reads go through RLS',
  foreign_keys_valid: 'FKs valid',
  sequences_ahead: 'Sequences ahead of max ids',
  extensions_present: 'Extensions present',
  media_references_resolve: 'Media references resolve',
  api_boots: 'API boots',
  within_rto: 'Finished under 1 h',
};
export interface RestoreDrillCheck {
  key: RestoreDrillCheckKey;
  /** From RESTORE_DRILL_CHECK_LABELS (set by the API, not the reporter). */
  label: string;
  passed: boolean;
  /** Short fixed-format text ("orders 12% below source at target time"); ≤ 200 chars. */
  detail: string | null;
}
export interface RestoreDrillDurations {
  restore_seconds: number | null;
  wal_replay_seconds: number | null;
  verify_seconds: number | null;
  /** Wall clock start → finish incl. provisioning (= measured RTO); ≥ the sum of the parts. */
  total_seconds: number;
}
/** DRILL-0007 (4-digit zero pad). */
export function restoreDrillReference(number: number): string {
  return `DRILL-${String(number).padStart(4, '0')}`;
}
export interface RestoreDrillSummary {
  id: string;
  number: number;
  /** DRILL-n */
  reference: string;
  started_at: string;
  finished_at: string;
  target_time: string;
  /** Free text from the report (the person who ran it). */
  run_by: string | null;
  /** Scratch host label from the report (never an address). */
  host: string | null;
  durations: RestoreDrillDurations;
  /** policy rto (3600). */
  target_seconds: number;
  result: RestoreDrillResult;
  /** Stored checks that passed. */
  checks_passed: number;
  /** Stored checks only: a mandatory check missing from the report is not counted (and the result is `failed`). */
  checks_total: number;
}
export interface RestoreDrill extends RestoreDrillSummary {
  /** pgBackRest label of the base backup restored from (or the provider's snapshot id in managed mode). */
  restored_from_label: string | null;
  /** Last transaction time actually recovered; null = unknown. */
  recovered_to: string | null;
  checks: RestoreDrillCheck[];
  /** Redacted plain text from the report (≤ 2,000 chars). */
  notes: string | null;
  /** Release (git SHA) that verified the restore. */
  release: string | null;
  /** Always "infrastructure/backup/restore-drill.sh". */
  report_source: string;
  received_at: string;
}
export interface RestoreDrillFilters { result?: RestoreDrillResult; cursor?: string; per_page?: number }
export interface RestoreDrillListMeta extends CursorMeta { total: number }

// ----- Summary, policy, overview (Figma 2158:11503) -----
export interface BackupRecoveryWindow {
  earliest_at: string | null;
  latest_at: string | null;
  /** (latest − earliest) in days, one decimal. */
  days: number | null;
}
/** ok · stale (last archived > threshold) · failing (failure newer than the last success) · off (archive_mode off) ·
 *  unknown (no live read and no report, or managed mode). */
export type WalArchiveState = 'ok' | 'stale' | 'failing' | 'off' | 'unknown';
export interface BackupWalStatus {
  state: WalArchiveState;
  last_archived_at: string | null;
  /** now − last_archived_at. */
  lag_seconds: number | null;
  failures_24h: number | null;
  /** "Failed to archive 00000001000000A2000000F3" style, redacted; null = none in 24 h. */
  last_failure_message: string | null;
}
export interface BackupRepository {
  size_bytes: number | null;
  full_count: number | null;
  differential_count: number | null;
  wal_size_bytes: number | null;
  encrypted: boolean;
}
export interface BackupLastDrill {
  id: string;
  number: number;
  started_at: string;
  duration_seconds: number;
  result: RestoreDrillResult;
  checks_passed: number;
  checks_total: number;
}
export interface BackupSummary {
  /** Same rules as the `backups` health component (P9B-11); `unknown` = No data. */
  status: HealthComponentStatus;
  /** Short reasons, worst first ("Last backup 31 h ago", "WAL archiving failing", "Restore drill overdue (41 days)"). */
  status_reasons: string[];
  mode: BackupMode;
  /** `BACKUPS_MONITORED`; false = the card is hidden and the backup rules show No data. */
  monitored: boolean;
  /** false until the backup host has reported anything ("No backups reported yet"). */
  configured: boolean;
  recovery_window: BackupRecoveryWindow;
  last_full: BackupRef | null;
  last_differential: BackupRef | null;
  wal: BackupWalStatus;
  repository: BackupRepository;
  last_drill: BackupLastDrill | null;
  /** Whole days since the last passed drill finished, set whenever it is more than 35 × 86,400 s old (the
   *  `restore_drill_overdue` threshold in exact seconds, so 35 days + 1 s gives 35); null when not overdue or no drill
   *  has passed. */
  drill_overdue_days: number | null;
  next_drill_due_at: string | null;
  /** Newest report from the backup host: mode `pgbackrest` — runs and status snapshots only (a drill comes from the
   *  drill VM and does not count); mode `managed` — drills count too. */
  reported_at: string | null;
  /** reported_at older than 2 × report_interval_minutes (P9B-9). */
  stale: boolean;
}
/** Read-only from config (Figma 2158:11887). Bucket and region are shown in full; credentials never (Q404). */
export interface BackupPolicy {
  mode: BackupMode;
  schedule: {
    /** "Sunday 02:00" */
    full: string;
    /** "Daily 02:00 except Sunday" */
    differential: string;
    wal_archive_timeout_seconds: number;
  };
  timezone: string;
  retention_days: number;
  encryption: boolean;
  repository: { type: string; bucket: string | null; region: string | null };
  targets: { rpo_seconds: number; rto_seconds: number };
  drill_interval_days: number;
  drill_overdue_after_days: number;
  report_interval_minutes: number;
  thresholds: { base_backup_max_age_hours: number; wal_max_lag_minutes: number };
  object_storage: { versioning: boolean; noncurrent_days: number; replicated: boolean };
  redis: { persistence: string; backed_up: false };
}
export interface BackupOverview {
  summary: BackupSummary;
  policy: BackupPolicy;
  /** The three backup rules (BACKUP_ALERT_RULE_KEYS). */
  alert_rules: AlertRule[];
  /** Open incidents naming `backups`, newest first (≤ 5). */
  open_incidents: IncidentSummary[];
  /** Runbook link target ("docs/deployment/BACKUP-RESTORE.md" or BACKUPS_RUNBOOK_URL). */
  runbook_url: string;
}

// ----- Machine reports (internal listener, bearer BACKUP_REPORT_TOKEN; never called by the SPAs) -----
// QA re-gate (PHASE-9B §16): every date-time is RFC 3339 with a year 1970–9999 (BACKUP_REPORT_TIME_PATTERN);
// finished_at − started_at ≤ BACKUP_LIMITS.spanMaxSeconds for runs and drills (else 422 on started_at); every number
// field must be a JSON integer (a numeric string, or 5.0 / 5e0, gets 422); tool_version, restored_from_label and
// release contain no control characters (BACKUP_REPORT_LINE_PATTERN).
/** POST /internal/backups/runs — idempotent by run_id. */
export interface BackupRunReportInput {
  run_id: string;
  kind: BackupRunKind;
  status: BackupRunStatus;
  started_at: string;
  finished_at: string;
  label?: string | null;
  size_bytes?: number | null;
  error?: string | null;
  reporter?: string | null;
  tool_version?: string | null;
}
/** POST /internal/backups/drills — idempotent by run_id. `label`, `passed` and `within_rto` are set by the API. */
export interface RestoreDrillReportInput {
  run_id: string;
  started_at: string;
  finished_at: string;
  target_time: string;
  result: RestoreDrillResult;
  run_by?: string | null;
  host?: string | null;
  restored_from_label?: string | null;
  recovered_to?: string | null;
  durations: { restore_seconds?: number | null; wal_replay_seconds?: number | null; verify_seconds?: number | null; total_seconds: number };
  checks: { key: RestoreDrillCheckKey; passed: boolean; detail?: string | null }[];
  notes?: string | null;
  release?: string | null;
}
/** POST /internal/backups/status — every 15 min from the backup host (pgbackrest info + pg_stat_archiver). */
export interface BackupStatusReportInput {
  reported_at: string;
  reporter?: string | null;
  earliest_recovery_at?: string | null;
  latest_recovery_at?: string | null;
  repository: { size_bytes: number; full_count: number; differential_count: number; wal_size_bytes: number; encrypted: boolean };
  archiver?: {
    last_archived_at?: string | null;
    last_archived_wal?: string | null;
    /** Cumulative pg_stat_archiver.failed_count (the API derives failures_24h from successive reports). */
    failed_count?: number | null;
    last_failed_at?: string | null;
    last_failed_wal?: string | null;
    archive_mode?: 'on' | 'off' | 'always' | null;
  } | null;
}
export const BACKUP_LIMITS = {
  runIdMax: 80, labelMax: 64, reporterMax: 64, toolVersionMax: 32, errorMax: 200, notesMax: 2000, runByMax: 80,
  checkDetailMax: 200, secondsMax: 86400, maxAgeDays: 30,
  /** finished_at − started_at of a run or drill (7 days). */
  spanMaxSeconds: 604800,
} as const;
/** Report date-times: RFC 3339, years 1970–9999, offset up to ±14:59 (BackupReportRules::TIME). */
export const BACKUP_REPORT_TIME_PATTERN =
  /^(19[7-9][0-9]|[2-9][0-9]{3})-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?([Zz]|[+-](0[0-9]|1[0-4]):[0-5][0-9])$/;
/** tool_version, restored_from_label, release: no control characters (BackupReportRules::LINE). */
// eslint-disable-next-line no-control-regex
export const BACKUP_REPORT_LINE_PATTERN = /^[^\x00-\x1F\x7F]*$/;
export const BACKUP_RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{8,80}$/;
export const WAL_SEGMENT_PATTERN = /^[0-9A-F]{24}$/;
export type BackupAuditAction = 'backup.tenant_rows_restored';
export const BACKUP_AUDIT_ACTIONS: readonly BackupAuditAction[] = ['backup.tenant_rows_restored'];
/** "1.4 GB" style (base 1024, one decimal from KB up; negative = freed, "−1.4 GB"); null → "—". */
export function formatBackupBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  const sign = bytes < 0 ? '−' : '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Math.abs(bytes);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return i === 0 ? `${sign}${v} B` : `${sign}${v.toFixed(1)} ${units[i]}`;
}

// =====================================================================================================================
// Phase 9d — security hardening (PHASE-9D-CONTRACT.md, ADR 0034; openapi 1.30.0). Figma `2167:11865`, `39:16118`.
// =====================================================================================================================

// ----- CSP (9d-A §2, P9D-4, P9D-5) -----
export type CspMode = 'off' | 'report-only' | 'enforce';
/** The app a report came from (the API itself sends no report directives). */
export type CspApp = 'storefront' | 'merchant' | 'admin';
export const CSP_APPS: readonly CspApp[] = ['storefront', 'merchant', 'admin'];
export type CspDisposition = 'enforce' | 'report';
/** Effective directives kept by the intake; anything else is stored as `other`. */
export const CSP_DIRECTIVES = [
  'default-src', 'script-src', 'script-src-elem', 'script-src-attr', 'style-src', 'style-src-elem', 'style-src-attr',
  'img-src', 'font-src', 'connect-src', 'media-src', 'frame-src', 'child-src', 'worker-src', 'manifest-src', 'object-src',
  'base-uri', 'form-action', 'frame-ancestors', 'require-trusted-types-for', 'trusted-types', 'other',
] as const;
export type CspDirective = (typeof CSP_DIRECTIVES)[number];
/** Figma class pill: Extensions / Content / Review / Investigate (§2.5). */
export type CspViolationClass = 'extension' | 'content' | 'review' | 'investigate';
export const CSP_VIOLATION_CLASS_LABELS: Record<CspViolationClass, string> = {
  extension: 'Extensions', content: 'Content', review: 'Review', investigate: 'Investigate',
};
export type CspRange = '24h' | '7d' | '30d';
/** Normalised blocked value: a keyword or `scheme://host[:port]`. */
export const CSP_BLOCKED_KEYWORDS = ['inline', 'eval', 'wasm-eval', 'data', 'blob', 'self', 'extension', 'trusted-types-sink', 'other'] as const;
export const CSP_LIMITS = { bodyMaxBytes: 16384, reportsPerBody: 20, fieldsPerHour: 1000, retentionDays: 30, blockedMax: 270, pageMax: 120 } as const;
export interface CspBlockedOrigin { origin: string; count: number }
/** One group of the CSP violations table (`2169:13004`), grouped by directive + app over the range. */
export interface CspViolationGroup {
  directive: CspDirective; app: CspApp; disposition: CspDisposition;
  reports: number;
  /** distinct page templates (never real URLs) */
  pages: number;
  last_seen_at: string;
  classification: CspViolationClass;
  /** at most 3, count desc */
  top_blocked_origins: CspBlockedOrigin[];
}
export interface CspViolationFilters { range?: CspRange; app?: CspApp; class?: CspViolationClass }

// ----- Dependency audit (§3, P9D-8, P9D-24) -----
export type DependencyEcosystem = 'composer' | 'pnpm';
export type AdvisorySeverity = 'critical' | 'high' | 'moderate' | 'low';
export const ADVISORY_SEVERITIES: readonly AdvisorySeverity[] = ['critical', 'high', 'moderate', 'low'];
export type SeverityCounts = Record<AdvisorySeverity, number>;
export interface DependencyEcosystemSummary {
  key: DependencyEcosystem; packages: number; counts: SeverityCounts; result: 'passed' | 'failed'; duration_seconds: number | null;
}
export interface DependencyAuditPolicy {
  /** CI fails on these severities in production dependencies ('critical','high'); dev: 'critical'. */
  fail_on_prod: AdvisorySeverity[]; fail_on_dev: AdvisorySeverity[];
  exception_max_days: number; exceptions_file: string;
}
export interface DependencyAuditSummary {
  /** false until the first report was pulled ("No dependency audit yet" `2167:12328`) */
  configured: boolean;
  last_run_at: string | null; commit_sha: string | null;
  /** older than 36 h (banner `2167:12344`) */
  stale: boolean;
  result: 'passed' | 'failed' | null;
  counts: SeverityCounts;
  ecosystems: DependencyEcosystemSummary[];
  ignored_count: number; next_ignore_expiry: string | null;
  policy: DependencyAuditPolicy;
}
export type AdvisoryStatus = 'open' | 'ignored';
export interface DependencyAdvisory {
  id: string; ecosystem: DependencyEcosystem; package: string;
  /** apps that ship the package, e.g. ['api'] or ['storefront','merchant-dashboard'] */
  apps: string[]; dev_only: boolean;
  advisory_id: string; title: string; severity: AdvisorySeverity;
  installed_version: string; fixed_version: string | null;
  first_seen_at: string; status: AdvisoryStatus;
  ignored_until: string | null; ignore_reason: string | null; linked_pr: string | null;
}
export interface DependencyAdvisoryFilters { severity?: AdvisorySeverity; status?: AdvisoryStatus; cursor?: string; per_page?: number }
/**
 * `dependency-audit.json` written by `.github/workflows/security-scheduled.yml` and pulled by the API
 * (`security:pull-dependency-audit`, P9D-24). Machine contract between INFRA and API; ≤ 5 MB.
 */
export interface DependencyAuditReport {
  schema: 'storeplix.dependency-audit.v1';
  run_id: string; commit_sha: string; started_at: string; finished_at: string;
  ecosystems: Array<{
    key: DependencyEcosystem; packages: number; result: 'passed' | 'failed'; duration_seconds: number;
    advisories: Array<{
      advisory_id: string; package: string; title: string; severity: AdvisorySeverity;
      installed_version: string; fixed_version: string | null; dev_only: boolean; apps: string[];
    }>;
  }>;
  exceptions: Array<{ advisory_id: string; package: string; reason: string; owner: string; expires_on: string }>;
}

// ----- Pentest findings (§6, P9D-12 – P9D-14, P9D-25) -----
export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export const FINDING_SEVERITIES: readonly FindingSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];
export type FindingStatus = 'open' | 'fixing' | 'fixed' | 'accepted_risk';
export const FINDING_STATUSES: readonly FindingStatus[] = ['open', 'fixing', 'fixed', 'accepted_risk'];
export const FINDING_STATUS_LABELS: Record<FindingStatus, string> = {
  open: 'Open', fixing: 'Fixing', fixed: 'Fixed', accepted_risk: 'Accepted risk',
};
export type FindingRetestStatus = 'pending' | 'passed' | 'failed' | 'not_needed';
/** P9D-14 fix deadlines in days from `found_on` (default due date in the drawer); null = no deadline. */
export const FINDING_SLA_DAYS: Record<FindingSeverity, number | null> = { critical: 3, high: 7, medium: 30, low: 90, info: null };
export const FINDING_LIMITS = { noteMin: 10, noteMax: 2000, acceptedMaxDays: 90, linkedFixMax: 200 } as const;
export interface FindingRetest { status: FindingRetestStatus; at: string | null; by: string | null }
export type FindingEventKind = 'imported' | 'status' | 'owner' | 'due' | 'retest' | 'note';
export interface FindingEvent {
  kind: FindingEventKind; from: string | null; to: string | null; note: string | null;
  actor: { id: string; name: string } | null; at: string;
}
export interface SecurityFindingSummary {
  id: string;
  /** PT-n */
  ref: string; title: string; area: string; severity: FindingSeverity;
  owner: { id: string; name: string } | null;
  due_on: string | null; overdue: boolean;
  status: FindingStatus; retest: FindingRetest;
}
export interface SecurityFinding extends SecurityFindingSummary {
  pentest_label: string; cvss: number | null; found_on: string;
  /** "report §4.2" style reference; the vendor PDF is never uploaded */
  report_ref: string; description: string;
  linked_fix: string | null; accepted_until: string | null; accepted_reason: string | null;
  /** optimistic concurrency token for PATCH (409 `finding_conflict`) */
  version: number;
  history: FindingEvent[];
}
export interface SecurityFindingFilters { status?: FindingStatus; severity?: FindingSeverity; cursor?: string; per_page?: number }
/** PATCH body: note always required (≥ 10 chars); Fixed needs retest.status 'passed'; accepted_risk needs reason + until (≤ 90 d). */
export interface SecurityFindingUpdateInput {
  version: number; note: string;
  status?: FindingStatus; owner_id?: string | null; due_on?: string | null;
  retest?: { status: FindingRetestStatus; at?: string | null; by?: string | null };
  linked_fix?: string | null; accepted_until?: string | null; accepted_reason?: string | null;
}
/** 422 `finding_rule` → `details.rule` */
export type FindingRuleViolation = 'note_required' | 'retest_required' | 'acceptance_expiry' | 'acceptance_reason' | 'acceptance_forbidden';
export function findingReference(n: number): string {
  return `PT-${n}`;
}

// ----- Audit chain (9d-B §4, P9D-15 – P9D-21) -----
/** `broken` = the row named by the newest failed verification; `legacy` = before the 9d cutover (never chained). */
export type AuditChainRowStatus = 'sealed' | 'pending' | 'legacy' | 'broken';
export interface AuditChainState {
  status: AuditChainRowStatus;
  /** tenant id or 'platform'; null while pending/legacy */
  chain_key: string | null; seq: number | null; hash: string | null; prev_hash: string | null;
}
export type AuditValue = string | number | boolean | null;
/** `values` = before/after recorded; `changed` = only the field name is known; `redacted` = secret/contact field, no values. */
export type AuditChangeKind = 'values' | 'changed' | 'redacted';
export interface AuditChange { field: string; kind: AuditChangeKind; before: AuditValue; after: AuditValue }
export const AUDIT_CHAIN_BREAK_REASONS = [
  'hash_mismatch', 'prev_mismatch', 'seq_gap', 'head_mismatch', 'checkpoint_mismatch', 'anchor_mismatch', 'version_unknown',
] as const;
export type AuditChainBreakReason = (typeof AUDIT_CHAIN_BREAK_REASONS)[number];
export const AUDIT_CHAIN_BREAK_LABELS: Record<AuditChainBreakReason, string> = {
  hash_mismatch: 'Hash mismatch', prev_mismatch: 'Previous hash mismatch', seq_gap: 'Missing entries',
  head_mismatch: 'Chain head mismatch', checkpoint_mismatch: 'Checkpoint mismatch', anchor_mismatch: 'Anchor mismatch',
  version_unknown: 'Unknown hash version',
};
export interface AuditChainBreak {
  chain_key: string; tenant: AdminShopRef | null; seq: number;
  /** null when the row is missing (seq_gap) */
  entry_id: string | null; action: string | null; occurred_at: string | null;
  reason: AuditChainBreakReason;
  stored_hash: string | null; recomputed_hash: string | null; prev_hash: string | null;
}
export type AuditVerificationScope = 'incremental' | 'full' | 'tenant';
export type AuditVerificationStatus = 'queued' | 'running' | 'passed' | 'failed' | 'error';
export interface AuditChainVerification {
  id: string;
  /** VER-n (auditVerificationReference) */
  number: number;
  scope: AuditVerificationScope; tenant: AdminShopRef | null;
  status: AuditVerificationStatus;
  triggered_by: { type: 'schedule' | 'staff'; id: string | null; name: string | null };
  rows_total: number | null; rows_checked: number; chains_checked: number; legacy_rows_skipped: number;
  /** 0–100 while running, else null */
  progress_percent: number | null;
  breaks: AuditChainBreak[];
  /** `timed_out` | `unsupported_version` | `internal` when status = error */
  error_code: string | null;
  queued_at: string; started_at: string | null; finished_at: string | null;
}
export interface AuditChainVerificationInput { scope: 'incremental' | 'full' | 'tenant'; tenant_id?: string | null }
/** Banner / tile states (`2169:13359` … `2169:13383`). */
export type AuditChainOverallStatus = 'never_verified' | 'verifying' | 'intact' | 'broken' | 'failed';
export interface AuditChainSummary {
  status: AuditChainOverallStatus;
  last_verified_at: string | null;
  entries_checked: number | null; entries_total: number | null; progress_percent: number | null;
  broken_at: { entry_id: string | null; sequence: number; occurred_at: string | null; action: string | null; chain_key: string } | null;
  failure_reason: string | null;
  current: AuditChainVerification | null; last_finished: AuditChainVerification | null;
  next_scheduled_at: string | null;
  chains: number; unsealed_rows: number; oldest_unsealed_seconds: number | null;
  legacy_rows_estimate: number | null; cutover_at: string | null; last_anchor_at: string | null;
}
export function auditVerificationReference(n: number): string {
  return `VER-${n}`;
}
export type AuditChainRowFilter = AuditChainRowStatus;
export const AUDIT_EXPORT_MAX_ROWS = 50000;
export type SecurityAuditAction =
  | 'audit_chain.verified' | 'audit_chain.verification_failed' | 'audit_chain.verification_started'
  | 'audit_logs.exported' | 'security_finding.imported' | 'security_finding.updated';
export const SECURITY_AUDIT_ACTIONS: readonly SecurityAuditAction[] = [
  'audit_chain.verified', 'audit_chain.verification_failed', 'audit_chain.verification_started',
  'audit_logs.exported', 'security_finding.imported', 'security_finding.updated',
];
export const SECURITY_ALERT_RULE_KEYS: readonly AlertRuleKey[] = ['audit_chain_broken', 'audit_seal_stale'];

// ----- Security page (`/security`, `2167:11866`) -----
export interface SecurityOverview {
  /** header pill + first tile: open (status open|fixing) critical+high findings and open critical+high prod advisories */
  open_high: { total: number; pentest: number; dependency: number };
  dependency_audit: DependencyAuditSummary;
  csp: {
    modes: Record<CspApp, CspMode>;
    sample_rate: Record<CspApp, number>;
    reports_24h: number; directives_24h: number; apps_24h: number;
    /** 0–1 share of extension reports in 24 h */
    extension_share: number;
  };
  pentest: {
    /** latest pentest label, e.g. "Pentest Jan 2027"; null when none imported */
    label: string | null;
    fixed: number; total: number;
    open_by_severity: Record<FindingSeverity, number>;
    retest_on: string | null;
  };
  audit_chain: AuditChainSummary;
  runbook_path: string;
}
