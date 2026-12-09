# Figma Design Index — source of truth for all UI

File: https://www.figma.com/design/2W1wMKN79hhcr1czQS63oN/Store-Plix
fileKey: `2W1wMKN79hhcr1czQS63oN`

Rule: UI must follow this Figma file. Do not invent visual styles. Pull exact tokens/specs with the
Figma MCP (load the `figma:figma-design-to-code` skill before `get_design_context`). Page metadata
is very large (Merchant Admin desktop ≈ 4.9 MB) — query a specific section/frame id, never a whole page.

## Pages
| id | Page |
|---|---|
| 0:1 | Cover |
| 2:2 | Foundations (01 Color `127:19`, 02 Typography `128:131`, 03 Spacing/radius/elevation `128:221`, 04 Iconography `128:28752`, 05 Logo `117:2`, 06 Favicon `130:319`) |
| 2:3 | Components |
| 43:13544 | Merchant Onboarding |
| 2:4 | Merchant Admin – Desktop |
| 141:31474 | Merchant Admin – Prototype |
| 22:1736 | Merchant Admin – POS |
| 2:5 | Merchant Admin – Mobile |
| 5:189 | Platform Admin – Desktop (→ super-admin app) |
| 1:9207 | Storefront |
| 2:6 | Storefront – Mobile |
| 154:455 | Flows |
| 178:468 | Feature Presentation |

## Merchant Admin – Desktop sections (page 2:4)
26:2144 Dashboard · 41:12363 Orders list/detail/actions · 41:12364 Orders unfinished/returns ·
41:12365 Shipments/printing/fake-order guard · 44:16156 Invoice & label templates ·
141:48129 Inbox (chats→orders) · 26:2147 POS overview · 60:8983 Products · 26:2146 Inventory ·
61:12478 Customers · 61:12479 Marketing · 140:30335 Automations · 60:11810 Reports sales/profit/delivery ·
144:41613 Reports expenses · 60:11061 Online store (themes, editor, pages, domain) ·
32:5329 Integrations list · 32:5330 Courier detail · 32:5331 Payments/tracking/messaging/AI ·
144:40725 Developer (API keys & webhooks) · 89:26676 Staff & roles · 60:11161 Settings ·
148:33261 Account · 71:21271 Help · 148:34032 States (empty/loading/error) ·
2007:46186 Online store V2 (proposal) · 2028:44400 Online store V3 (proposal)

## Core tokens (from Foundations · 01 Color variables)
- brand: 50 #f3f2ff · 100 #e4e2ff · 500 #7a74ff · 600 #5b53ff (primary) · 700 #463ee0
- accent: 100 #ffe8e2 · 500 #fc856d (coral)
- text: primary #0d0d18 · secondary #5c6078 · muted #81859f · inverse #ffffff
- surface: canvas #fcfcfc · card #ffffff · subtle #f3f4f8
- border: default #ecedf2 · strong #d9dbe5
- status: success #14833b/bg #e3f4e8 · warning #b76e00/bg #fff2d9 · danger #c8312b/bg #fce6e5 · info #2563eb/bg #e3ecfd
- type (Inter): Display/40 bold 40/48 · Heading/20 semibold 20/28 · Body/16 400 16/24 · Body/14 400 14/20 ·
  Body/14 Semibold 600 14/20 · Caption/12 400 12/16 · Caption/12 Medium 500 12/16
- Elevation/1: 0 1px 3px #1A1F1A14, 0 4px 12px #1A1F1A0F
- Spacing / radius: read frame 128:221.

Brand assets (logos, favicons): `assets/brand/`.

## Online store V3 — "premium & simple" (section 2028:44400) — Phase 3 primary UI
Decision (Phase 3): V3 is the editor/online-store UI. Frame ids (each frame = Sidebar + Main unless noted):
| Screen | Frame | Notes |
|---|---|---|
| Overview | `2028:44401` (Main `2028:44403`) | |
| Themes (gallery + current theme) | `2032:44891` (Main `2032:44893`) | 9 library cards; only "Gallery" has storefront designs |
| Brand style | `2035:46054` (Main `2035:46056`) | logo/icons, style presets, colours, fonts, corners, draft bar |
| Pages | `2036:46279` (Main `2036:46281`) | |
| New page dialog | page `2046:48852`, dialog `2046:49298` | templates |
| Navigation | `2037:46510` (Main `2037:46512`) | menus + tree + live preview |
| SEO overview / SEO settings | `2043:47848` / `2044:48073` (Main `2044:48075`) | Phase 3 builds a subset of settings |
| Editor · Home · Desktop (shell, section list, settings panel, preview) | `2045:48301` (Toolbar `2045:48302`, Body `2045:48342`) | block actions `2057:51109`, Show on `2057:51202`, full-screen tooltip `2047:49090` |
| Editor · Block design (Design tab) | `2050:49617` (Toolbar `2050:49618`, Body `2050:49660`) | |
| Editor · Full screen | `2047:49102` (bar `2047:50107`) | |
| Editor · Landing page · Phone | `2045:48770` | device toggle reference (landing pages out of scope) |
| Media picker (hero image) | `2053:50828`, picker `2053:51939`; dragging `2054:51605` | |
| Quick pick (Brand style logo) | `2053:52101`, picker `2053:52607` | |
| Local components | `2033:46024`: OS3/NavPill `2033:46029`, Locked block dropdown `2057:51297`, Show on submenu `2057:51337` | |
| Out of scope (Phase 3) | Shop settings `2031:44654`, Popups `2038:46729`, Cart settings `2040:46952`, Landing pages `2041:47174`, Domains `2042:47403`, Buy a domain `2042:48250`, Media library `2051:50179` / `2052:50386` / `2052:51024` | |

V1 frames still referenced: Edit page (block list) `74:22532`.

## Storefront (page 1:9207) — theme "Gallery" (code `modern-commerce`)
Home desktop `1:10112` · tablet `1:10482` · mobile `1:10335`. Sections (desktop / mobile): Hero `1:10114` / `1:10337` ·
Shop by age `1:10153` / `1:10355` · Flash sale `1:10195` / `1:10373` · Categories `1:10216` / `1:10391` ·
New arrivals `1:10225` / `1:10406` · Editorial · Winter `1:10238` / `1:10419` · Three worlds `1:10248` / `1:10427` ·
Bestsellers `1:10279` · Promises `1:10292` / `1:10456` · Reviews & club `1:10297` / `1:10461`.
Chrome `1:10644`: header desktop `1:10645`, footer desktop `1:10700`, header mobile `1:10751`, footer mobile `1:10765`,
tab bar `1:10782`, header tablet `1:10799`. Menu drawer `1:14585`, mega menu `1:13837`.
Templates: PLP `1:10821` / `1:10946` · PDP `1:11034` / `1:11250` · Cart `1:11378` / `1:11506` · Checkout `1:11591` / `1:11690` ·
Order confirmed `1:11788` · Track order `1:11959` · Search `1:12443` · Flash sale page `1:12628` · About `1:13114` / `1:13189` ·
Help centre `1:13264` · Journal `1:13401` · Article `1:13455` · 404 `1:13565` / `1:13588`. Foundations `1:9864`, components `1:9319`, photography `1:9800`.
Storefront – Mobile (page 2:6): Product + order form `16:2`, Cart `31:6473`, Checkout `32:5087`, Order placed `33:5751`,
Track order `33:5864`, Landing page COD offer `149:1009`, Policy page (Delivery & returns) `149:1294`.

## Phase 4 — catalog, inventory, customers, dashboard (PHASE-4-CONTRACT §9)
Each desktop frame = Sidebar + Main (1440 wide).
| Screen | Frame | Notes |
|---|---|---|
| Dashboard | `10:600` (Main `10:754`; header `10:782`; KPI row `10:797`, KPI tiles `13:964`, hero money `10:798`; Today to-do `10:958`, Restock task `10:1011`) | Phase 4 builds catalog/stock cards + empty states; order/money widgets (`10:786`, `10:890`, `10:1024`, `10:1061`, `10:1085`, `10:1115`, `10:1168`) are Phase 5/7 |
| Products list | `60:8984` (Main `60:8986`); Product row `60:11336` | |
| Product editor | `60:9381` (Main `60:9383`); Variant row `61:13220` | |
| Categories & collections | `60:9778` (Main `60:9780`); Category row `63:13890` | Collections deferred |
| Import products (CSV) | `60:10175` (Main `60:10177`); Column map row `63:16638`; Import preview row `63:16857` | Also used for customer import |
| Product reviews / Barcode labels | `60:10572` / `147:32835` (label `147:32805`) | Deferred |
| Local components · Products | `60:10969` | |
| Inventory (stock levels) | `11:589` (Main `11:743`) | Stock levels + Stock movements tabs; **Purchase orders + Suppliers tabs, INCOMING column and reorder card from Phase 8.8b**; **location selector `11:842` and Warehouses tab `11:808` from Phase 8.8c part A**; **"Transfer stock" `11:788`, Transfers and Stock count tabs from Phase 8.8c part B** (below) |
| Purchase orders / New PO / Receive / Transfers / Stock count / Suppliers | `35:5619` / `35:6210` / `36:6607` / `153:34425` / `153:35246` / `153:35999` | Purchase orders, New PO, Receive, Suppliers → **Phase 8.8b** (below); Receive at → **Phase 8.8c part A**; Transfers, Stock count → **built in Phase 8.8c part B** (below) |
| Customers list | `63:14972` (Main `63:14974`); Customer/Row `61:12494`; Avatar `61:12493` | |
| Customer detail | `64:16382` (Main `64:16384`) | Contact, tags, notes only |
| Customer segments / Blocked | `65:16718` / `66:17034` | Deferred |
| Local components · Customers & Marketing | `61:12480` | |
| States: Orders empty / Products empty / Loading-error-no results | `148:34033` / `148:34667` (Card / Empty `148:35263`) / `148:35298` (Loading `148:35302`, Error `148:35336`, No results `148:35352`, Banners `148:35364`) | |
| Mobile (page 2:5): Today / Orders / Order detail / Create order / More / Products | `31:4281` / `31:4886` / `32:309` / `32:6124` / `32:6541` / `139:1077` | Components section `30:3010`: StatusBar `30:3012`, MobileTabBar `30:3170` (Today `30:3022`, Orders `30:3059`, Products `30:3096`, More `30:3133`), OrderCard `30:3171`, MenuRow `30:3202`, ProductCard `139:1065`. No mobile frames for editor, categories, inventory, customers, import |
| Onboarding 05 Add first products | `50:312` | **No mobile frame**: `54:941` (listed as M5) is the mobile "You're live" screen (Phase 5.13) |

## Phase 5 — commerce (PHASE-5-CONTRACT §5, §9, §11)
Frame names and scope as cited in the contract. 5a = built now; "Deferred" frames are recorded, not built.

### Storefront (theme "Gallery"; desktop page 1:9207, mobile page 2:6) — contract §5
| Route | Desktop | Mobile | Notes |
|---|---|---|---|
| PDP `/products/[slug]` | `1:11034` | `1:11250` | Mobile "Product + order form" `16:2` deferred |
| PLP `/c/[slug]` | `1:10821` | `1:10946` | Filters: price + in stock only |
| Search `/search?q=` | `1:12443` | — | Same grid as PLP |
| Cart `/cart` | `1:11378` | `1:11506` / `31:6473` | |
| Checkout `/checkout` | `1:11591` | `1:11690` / `32:5087` | COD only in 5a |
| Thank-you `/checkout/thank-you` (Order confirmed) | `1:11788` | `33:5751` (Order placed) | |
| Track order `/track` | `1:11959` | `33:5864` | Number + phone |
| Header/footer (cart badge, Track order link, Pay with) | chrome `1:10644` | | |
| Deferred | Flash sale page `1:12628`, Landing page COD offer `149:1009`, Product + order form `16:2` | | §11 |

### Merchant dashboard (file `2W1wMKN79hhcr1czQS63oN`) — contract §9
States everywhere: Loading `148:35302`, Error `148:35336`, No results `148:35352`; empty Orders `148:34033`.
| Screen / route | Frame | Notes |
|---|---|---|
| Orders `/orders` | `7:276` (section `41:12363`) | Status tabs, filters, table, bulk bar |
| Order detail `/orders/:id` | `33:3676` | |
| Cancel order dialog | `41:9687` | |
| Edit order `/orders/:id/edit` | `144:46654` | Contact + address + note only; "Edit items" is 5b |
| Create order `/orders/new` | `39:14382` | |
| Customers / Customer detail (orders table, counts) | `63:14972` / `64:16382` | Also listed under Phase 4 |
| Coupons `/marketing/coupons` ("Discounts & coupons") | `67:18689` | Section Marketing `61:12479` |
| Create / edit coupon | `68:19255` | |
| Settings → Shipping & delivery `/settings/shipping` | `60:14364` | Zones, free delivery, pickup addresses |
| Settings → Shipping · Edit zone drawer | `66:17755` | Area picker |
| Settings → Payments & checkout `/settings/payments` | `60:14865` | COD toggle only; others "Coming soon" |
| Settings → Notifications `/settings/notifications` | `60:15863` | New-order email + customer SMS toggles, language |
| Settings → Taxes & invoices `/settings/invoices` | `60:16858` | Invoice numbering (order prefix) only |
| Onboarding 06 Delivery `/onboarding/delivery` | `50:604`; connect courier card `45:8086` | Courier connect disabled (5b) |
| Onboarding 07 Get paid `/onboarding/payments` | `52:564` | COD only; gateways disabled (5b) |
| Onboarding 08 You're live `/onboarding/live` | desktop `52:765`, mobile `54:941` | |
| Dashboard `/` (orders widgets) | `10:600`, mobile `31:4281`; KPI tiles `13:964`, Needs you today `10:958`, Orders waiting `10:1115`, Best sellers `10:1168` | Range toggle, Sales chart `10:890`, Orders by source `10:1024`, Courier performance `10:1061`, Money flow `10:1085` deferred |
| Mobile (page 2:5) | Orders `31:4886`, Order detail `32:309`, Create order `32:6124`, OrderCard `30:3171`, tab bar Orders `30:3059` | |

### Deferred Phase 5 frames (contract §11)
5a record. What Phase 5b built from these frames, and what stays deferred, is in "Phase 5b" below.
| Area | Frames | Goes to |
|---|---|---|
| Orders | Request advance payment `144:46081`, Bulk book courier `39:18808`, Unfinished orders `39:9461`, Returns & exchanges `39:9900`, Return detail `146:32329` | 5b / Phase 8 |
| Shipments & printing | Shipments `39:10347`, Shipment detail `146:33100`, Invoices & labels `39:10790`, templates `44:16156` (A4 `42:11175`, 80 mm `42:12238`, A5 `42:13193`, packing slip `44:12097`, Pathao `44:13094`, RedX `44:14203`, Steadfast `137:30097`), Fake order guard `39:11233` | 5b / Phase 8 |
| Integrations | List `14:980`, Connect bKash `32:3770`, Steadfast disconnect `32:4182`, courier detail tabs `22:1181`, `29:1814`, `29:2562`, `31:2231`, `31:2905`, `31:3581`, Pathao `152:34534` | 5b / Phase 8 |
| Marketing | Overview `66:19179`, SMS & WhatsApp campaigns `70:19774` → **Phase 8.5 (see below)**; Abandoned cart recovery `71:20614` → **Phase 8.6 (see below)** | 8.5 / 8.6 |
| Settings | Policies & legal pages extras `87:25694` | Later |

## Phase 5b — online money, couriers, documents, order changes (PHASE-5B-CONTRACT §10, §11, §14)
Frames as cited in the contract and in the app code comments (`apps/merchant-dashboard/src`, `apps/storefront`).
**Built** = shipped in 5b (fake gateway/courier drivers; real providers pending sandbox certification). **Partly** =
the frame is used but some of its elements are deferred. **Deferred** = recorded, not built (contract §14). States
everywhere: Loading `148:35302`, Error `148:35336`, No results `148:35352`.

### Merchant dashboard
| Screen / route | Frame(s) | Status | Not built (→ where) |
|---|---|---|---|
| Integrations `/integrations` (section `32:5329`) | `14:980` | **Built** (5b-2/5b-3): chips All / Connected / Couriers / Payments; Steadfast, Pathao, RedX, bKash, SSLCommerz cards | Paperfly, CarryBee, Nagad, EPS, aamarPay, PayStation, Marketing & tracking, Messaging, AI, Developer banner: hidden (later 5.x drivers, Phase 7/8) |
| Connect gateway wizard (dialog) | `32:3770` (wizard frame `32:4105`) | **Built** (5b-2): 4-step rail, Sandbox/Live, test payment, go live | Setup guide link |
| Courier connect + manage (section `32:5330`) | Overview `22:1181`, Status webhook `31:2905`, Pathao `152:34534`; wizard frame `32:4105` | **Partly** (5b-3). Built **as a dialog** on the wizard frame, not as the `/integrations/couriers/:provider` page of §10: Connection card (masked keys, Edit keys, Test connection, Disconnect), Booking rules (Pickup from, Cash to collect = due, parcel description, default weight; Pathao store / delivery type / item type; RedX pickup store), webhook URL + Bearer/secret with Rotate (shown once) | Recent shipments, "This month" column, webhook event log and 24 h counts, status-mapping table (not in 5b); Book automatically / Print label after booking `29:1814` (Q62, Phase 8); Fraud check `29:2562` (Phase 8, Q23); COD & payouts `31:2231` (Q49, Phase 7); Activity log `31:3581`; Connection health; Send test event; Steadfast disconnect frame `32:4182` not referenced |
| Shipments `/shipments` (section `41:12365`) | `39:10347` | **Built** (5b-3): Sync now, Book parcels, KPI tiles incl. COD held by couriers, Needs attention (Call customer), courier chips, filters, table, bulk Print labels / manifest CSV | Reschedule, Request return, View payouts |
| Bulk book courier | `39:18808` | **Built** (5b-3): bulk dialog (≤ 500) and the single-order "Book with {courier}" variant | — |
| Shipment detail `/shipments/:id` | `146:33100` | **Built** (5b-3): stepper, tracking timeline + Refresh, parcel and COD cards, Print label, Open in courier, Cancel / Mark cancelled | Call rider, rider card, risk badge, Change address or COD, Ask to hold (Phase 8) |
| Order detail additions `/orders/:id` | `33:3676` | **Built** (5b-2/3/4/5): courier card (Book with …), Payments card (online charges, links, gateway refund), Invoice button, Create return, Edit items link | Risky banner, Delivery record → Phase 8.8a (own-shop bar only; cross-shop stays Q23) |
| Ask for an advance (dialog) | `144:46081` | **Built** (5b-2): Delivery charge / Part payment % / Full / Custom, gateway, expiry 2 h–48 h, SMS preview, cancel-if-unpaid, Copy link instead; active-link banner | — |
| Edit order · Edit items `/orders/:id/edit` | `144:46654` | **Built** (5b-5): lines, add product (Create order picker `39:14382`), What changes quote, reason, SMS toggle; read-only banner when booked | Scan barcode; courier COD update after booking (Q56) |
| Returns & exchanges `/returns` | `39:9900`, detail panel `146:32329` | **Built** (5b-5): KPI tiles, status tabs, table, side panel (approve/reject/receive with checks + restock, refund, exchange order + difference link, timeline) | Customer photos / shopper-initiated returns (Q57), courier return pickup, Return policy (Phase 8) |
| Invoices & labels `/orders/print` | `39:10790`; templates section `44:16156`: A4 `42:11175`, 80 mm `42:12238`, A5 two-up `42:13193`, packing slip `44:12097`, labels Steadfast `137:30097` / Pathao `44:13094` / RedX `44:14203` | **Built** (5b-4): Not printed / Printed today, template cards, sandboxed preview, print settings, Print N / Download PDF. The three label frames are one `label_4x6` layout whose header shows the shipment's courier | Printer select, Edit templates (free layout), VAT on top (Q52) |
| Settings → Payments & checkout `/settings/payments` | `60:14865` | **Partly** (5b-2): COD, Advance delivery charge (`cod_advance`), full online payment per gateway, connected gateways list | 2 % online discount, advance rules list, WhatsApp link, order form fields, OTP, settlement text (Phase 8) |
| Settings → Taxes & invoices `/settings/invoices` | `60:16858` | **Built** (5b-4): VAT display (none / prices include VAT) + rate, BIN, invoice footer | VAT added on top (Q52) |
| Onboarding 06 Delivery `/onboarding/delivery` | `50:604`, card `45:8086` | **Built** (5b-3): courier Connect opens the courier dialog; Connected ✓ state; copy "Book parcels and track them here" | "COD settled in 48 h" claim not used |
| Onboarding 07 Get paid `/onboarding/payments` | `52:564` | **Built** (5b-2): "Collect delivery charge in advance" toggle, bKash / SSLCommerz Connect → `32:3770`, checkout preview | EPS card hidden |
| Dashboard `/` | `10:600`; Needs you today `10:958`, Orders waiting `10:1115` | **Built** (5b): "Awaiting payment", "N unpaid online orders", "Book N parcels" (`to_book`), "N delivery problems" (`shipments.problems`) | Courier performance `10:1061`, Money flow `10:1085` (Phase 7.4) |
| Mobile (page 2:5) | Orders `31:4886`, Order detail `32:309`, OrderCard `30:3171` | **Built**: cards stacked; Shipments / Returns / Edit items responsive at 390 px (no dedicated mobile frames) | — |
| Deferred, unchanged | Unfinished orders `39:9461` | **Deferred** (Phase 8) | Fake order guard `39:11233` → Phase 8.8a (below) |
| Developer API keys/webhooks | `144:40725` | Moved to Phase 8.4 (see below) | |

### Storefront (theme "Gallery")
| Route | Frame(s) | Status |
|---|---|---|
| `/checkout` (payment section) | `1:11591`, mobile `1:11690` / `32:5087` | **Built** (5b-2): COD, bKash, "Card or mobile banking" (SSLCommerz), advance delivery charge option |
| `/checkout/payment-result` | reuses thank-you `1:11788` | **Built** (5b-2): paid / pending (polling) / failed with retry and "Pay on delivery instead" |
| `/checkout/thank-you` | `1:11788`, mobile `33:5751` | **Built**: payment status line, retry / switch to COD |
| `/pay/[token]`, `/pay/result` | none in Figma: composed from checkout / thank-you components | **Built** (5b-2), `noindex` |
| `/track` | `1:11959`, mobile `33:5864` | **Built** (5b-3): courier status and times only (no rider data) |

## Phase 8.1 — super admin (page 5:189 "Platform Admin – Desktop"; PHASE-8-1-CONTRACT §7)
1440-wide frames, PlatformSidebar `15:2`. Sections: `26:2330` Overview · `26:2331` Components · `31:6763` Merchants ·
`31:6764` Billing & plans · `49:7263` Sign in · `49:7264` Merchant actions · `49:7265` Revenue & integration health ·
`49:7266` Risk network · `49:7267` Support & announcements · `49:7268` Themes & templates · `49:7269` Team & audit ·
`49:7270` Settings. The page has **no** empty/loading/error states: use `148:34032`.

| Screen | Frame | 8.1 |
|---|---|---|
| Sign in / 2FA | `44:4707` / `44:4784` | Build (no "keep me signed in", no security key, no trust device) |
| Dashboard | `15:123` | Subset: shop counts + "Needs attention" + new merchants; metrics are 8.2 |
| Merchants | `32:5527` | Build without MRR/GMV/orders/health/last-active columns, bulk bar, Export, Add merchant |
| Add merchant | `46:6071` | Not built (Q99) |
| Merchant detail | `33:4851` | Overview, Billing, Domains (composed), Staff, Audit log tabs; Orders, Integrations, Notes hidden |
| Change plan | `45:4989` | Build without "Charge today" (Q95) |
| Suspend | `45:8866` | Build; reactivate + impersonation reason dialogs composed from it |
| Impersonation mode (merchant app) | `44:15709` | Build (banner + amber frame in the merchant dashboard) |
| Billing & subscriptions | `34:859` | Invoice table only (KPIs, retry queue, dunning hidden, Q97) |
| Invoice drawer | `36:1598` | Build without Refund; + Mark paid / Void / Resend menu |
| Settings – Domains & SSL | `45:8156` | Custom domains table only, as its own "Domains" page |
| Team & roles / Invite | `39:12019` / `45:9344` | Build; matrix read-only (Q96), no active sessions |
| Audit log | `39:16118` | Build without hash chain, diff, Export CSV (Q100) |
| Plans & pricing | `35:1193` | Not built (Q98) |
| Components | StatusPill `31:6633`, Checkbox `31:6638`, MerchantRow `31:6639`, InvoiceRow `31:6672`, PlanCard `31:6696`, AuditLogRow `39:16461` | Reuse |
| Later | Revenue `39:12705`, Integration health `39:13048`, Incident `43:12377`, Risk `39:13391` / `43:13011`, Support `39:15432`, Announcements `39:15775`, Themes `39:11676` / `43:11825`, Settings `39:12362`, `45:5681`, `46:6794`, `46:7881`, `47:7183`, `48:7165` | 8.2+ |

## Phase 8.3 — custom roles & permissions (page 2:4, section `89:26676`; PHASE-8-3-CONTRACT §7)
The section has three 1440-wide desktop frames and **no** mobile frames (Q125); states from `148:34032`.

| Screen | Frame | 8.3 |
|---|---|---|
| Staff `/staff` | `60:15363` (Main `60:15365`) | Build: Team table with role names, **Roles** card, editable **Roles & permissions** matrix (rows = permission keys by group). Not built: Online now, Actions today, Staff sign-in security, Add seats |
| Invite staff modal | `90:26504` (modal `90:26879`) | Build role radio list (Manager, Staff, custom roles). Not built: phone/SMS invite (Q121), Warehouse access (Q119), "Permissions for this person" (Q120) |
| Role detail / new role `/staff/roles/:id`, `/staff/roles/new` | `90:26913` (Main `90:26915`) | Build: role details, People with this role + Assign, permission cards with toggles, Sensitive block, Duplicate role, Save role, Unsaved changes bar; + Delete role (composed). Not built: Warehouse access (Q119), "Change price on an order" and "Delete orders" rows (Q115) |

## Phase 8.4 — developer API keys & webhooks (page 2:4, section `144:40725`; PHASE-8-4-CONTRACT §7)
One 1440-wide desktop frame and **no** mobile frames (Q137: cards stack below `lg`, tables scroll inside their card);
states from `148:34032`. Figma prefixes `gs_live_` / `gs_test_` are the old brand: keys are `sp_live_` only (Q127).
Status: **In progress** (8.4 build; defaults Q126–Q137 accepted 2026-11-24).

| Screen | Frame | 8.4 |
|---|---|---|
| Developer `/integrations/developer` | `144:40726` | Build: header "Developer · API & webhooks" + "API docs" (hidden without `DEVELOPER_DOCS_URL`) + "+ Create API key"; plan note `144:41323` ("Growth plan" instead of Figma "Pro plan", Q126; trial variant); API keys card (name/created by, masked key, scope tags, last used, Rename/Revoke); Webhooks card (endpoint + last delivery or "Failing since", event tags, Success · 7 days pill, Edit / Send test event / Disable / Delete; "Events you can send" footer); Signing secret card (reveal, copy, rotate with 24 h overlap); Recent deliveries (last 5) + Log drawer with filters, detail and Resend, "Resend failed (n)"; Build with Storeplix card (API reference, Rate limits). Not built: test-mode keys (Q127), Postman collection row (Q134), docs links when no docs URL is configured |
| Create API key modal (composed) | — (uses `144:40726` tags and form tokens) | Build: name, scope checkboxes grouped read/write (implied read auto-checked, non-grantable disabled with tooltip), Include costs (only with `costs.view`); success step shows the plain key once with Copy + "I've stored it" |
| Add / edit endpoint modal (composed) | — | Build: URL, events checklist with Select all, description |
| Integrations list banner | `32:5329` | Build: "Developer · API & webhooks" card linking to the page, hidden without `developers.manage` |

## Phase 8.5 — marketing campaigns SMS + email (page 2:4, section `61:12479`; PHASE-8-5-CONTRACT §8)
Desktop frames only, **no** mobile frames (Q151: cards stack below `lg`, phone preview moves under the form, tables
scroll inside their card, 375 px usable); states from `148:34032`. WhatsApp has no provider: every WhatsApp element is
hidden and **Email** takes its slot (same components). Status: **In progress** (8.5 build; defaults Q138–Q151 accepted
2026-11-24).

| Screen | Frame | 8.5 |
|---|---|---|
| Marketing overview `/marketing` | `66:19179` (Main `66:19181`) | Build: header + range dropdown (7/30/90 days), "+ Create coupon", "+ New campaign"; tabs Overview · Coupons (n) · Campaigns (n); KPI tiles `39:9401` Revenue from marketing (± %), Orders from campaigns (n % of all orders), Messages sent (composed: "SMS + email, this month: n of allowance"), Unsubscribes (composed); stacked weekly revenue chart, series Coupons + Campaigns (legend "SMS & WhatsApp" → "Campaigns"); Active coupons card; Start something new: Discount coupon, SMS campaign (no price text), **Email campaign** (composed, WhatsApp slot); Recent campaigns table (CHANNEL tag SMS info / Email brand) + "See all n →". **Hidden:** Automations tab (8.6), Carts recovered and Return on spend tiles, Cart recovery series, "Best week yet" banner, Abandoned cart card, WhatsApp broadcast |
| Campaigns list `/marketing/campaigns` | composed from Recent campaigns `66:19809` + Tab `39:9419` | Build: status tabs All / Scheduled / Sending / Sent / Drafts, search, row menu (Edit, Duplicate, Cancel/Unschedule, Delete draft), empty state `148:34032` |
| New / edit campaign `/marketing/campaigns/new`, `/:id/edit` | `70:19774` (Main `70:19776`) | Build: Save draft, Send test to me, Schedule / Send campaign (confirm with recipients + allowance); Channel ChoiceCards SMS + **Email** ("n left"); Audience segment select with params, "Skip Risky customers (n)", "Skip anyone who ordered in the last 7 days (n)", disabled checked "Opted-out customers are never messaged (n)" (was "replied STOP", Q141), "N customers will get this message" + risk split; Message: বাংলা / English chips, Template picker (4 templates, Q150), merge tags, SMS counter/segment bar with greyed prefix + footer, Email subject; When to send (store tz, quiet-hours error); Preview on phone (SMS bubble with "n parts"; email card); **Allowance** card replaces Cost estimate. **Hidden:** WhatsApp card, ৳ rate/total, Top up, "Expected orders", send-time hint (Q148), money-saving text |
| Campaign detail `/marketing/campaigns/:id` | composed (page header + KPI tiles `39:9401` + table) | Build: status pill + channel tag + state actions; tiles Recipients, Sent, Orders, Revenue + caption failed/skipped/unsubscribed; message card; recipients table (needs `customers.view`; masked addresses); polls every 5 s while `sending` |
| Customer detail "Marketing" row | composed in Customers `61:12478` | Build: SMS / Email each Subscribed · Unsubscribed <date> (by customer / by you) · Not eligible · No address; "Stop marketing messages" / "Allow again" (merchant-owned only, `customers.edit`) |
| Storefront unsubscribe `/u/{code}` | composed (theme layout, Gallery tokens) | Build: store logo/name, "You get {SMS|emails} from {store} at {masked}", Unsubscribe → confirmation + Subscribe again; invalid and test states; `noindex`, no-store; reachable in Coming-soon mode |

## Phase 8.6 — automations + checkout recovery (page 2:4, sections `140:30335` and `61:12479`; PHASE-8-6-CONTRACT §10)
Desktop frames only, **no** mobile frames (Q166: cards stack below `lg`, flow column above the side cards, tables scroll
inside their card, 375 px usable); states from `148:34032`. Only the 5 shipped recipes appear (Q153); WhatsApp,
risky-order holds, courier success rate, click tracking and cost are hidden, never faked (Q164). Status: **In progress**
(8.6 build; defaults Q152–Q166 accepted 2026-11-24).

| Screen | Frame | 8.6 |
|---|---|---|
| Automations `/marketing/automations` | `140:30336` (Main `140:30338`) | Build: header buttons "Run log" (`140:30927`) and "+ New automation" (`140:30929`, scrolls to recipes); KPI tiles `39:9401` Active recipes ("n draft · n total"), Runs this week ("n % succeeded"), **Messages sent** (composed: "this month · n left"), **Carts recovered** (composed: "৳ x · last 30 days"); "Your automations" card `140:30980` (recipe + trigger → action tags `39:4554`, runs · 7 days, last run / "Draft", ON toggle `21:202`, pill `140:30981` "n on", quiet-hours note `140:31117` with the 9 PM – 9 AM / max 2 a day copy); "Recent runs" `140:31122` (last 6, See all → run log); "Start from a recipe" `140:31182` (tiles for recipes with `added=false`, "Use recipe"). Free plan: plan note + See plans, create/enable disabled; "Paused — not in your plan" pill. **Hidden:** Risky orders held and Time saved tiles; recipe tiles Order received SMS, Hold risky COD orders, Auto-book courier, Close COD orders, Ask for a review, Cancel unpaid advance |
| Recipe editor `/marketing/automations/:id` | `141:30622` | Build: header (name, "Automations › Recipe · last edited by …"), "Test with an order", "Save changes" (`141:31215`); flow column `141:31218`: When `141:31219` (read-only trigger, order-channel chips `39:4594` only where allowed), If `141:31289` (condition rows limited to the recipe's list, ≤ 5; hidden when the recipe has none; "Yes" / "Otherwise" connectors), Then `141:31369` (fixed actions with optional-step toggles, SMS preview `141:31307` "SMS · {language} · n part(s)" + "Edit message" with the 8.5 editor at 3 parts), Otherwise ("Nothing happens. The run is logged as skipped."); side: Recipe settings `141:31402` (ON toggle, Name, parameter Fields `39:4614`), Test with an order `141:31433` (subject picker + check/cross results + rendered message), Last 7 days `141:31459`. **Hidden:** Add a step, drag handles, per-step more menus, Messenger / POS chips, Courier success rate, "Match any" |
| Abandoned cart recovery `/marketing/automations/checkout-recovery` | `71:20614` | Build: pill On / Off / Draft, "Send test", "Save changes"; KPI tiles `71:21021` Carts left behind, Recovered, Revenue won back, **Messages sent** (replaces Cost); flow card: trigger row, wait pill (15/30/60/120/180 min), Recovery/Step `71:20588` ×2 (channel icon, toggle, message box with first product photo + sample, Sent · Recovered · Revenue), "Wait {hours} hours · only if still no order", coupon select, "Stop when an order is placed", exit row; side: Recent carts `71:21183` (60 s poll; pills Recovered / Waiting · step n / SMS sent / Email sent / Skipped · reason / Opted out), Recovered per day (14 bars), Rules (Skip risky toggle, Quiet hours shown on + disabled, One coupon per phone read-only/hint). **Hidden:** Clicked column, Add a step, WhatsApp channel, Cost tile |
| Run log `/marketing/automations/runs` | composed (page header + filters + table, states `148:34032`) | Build: automation filter, status chips All / Completed / Waiting / Skipped / Stopped / Failed; columns time, automation, subject, contact (masked), outcome pill + reason, steps summary; row expands to steps; cursor "Load more" |
| Marketing overview additions | `66:19179` | Build (unhidden from 8.5): Automations tab (count of `on`), Carts recovered tile, Cart recovery chart series, Abandoned cart recovery quick-create card. Unsubscribes tile removed (four tiles, PO 2026-11-24). Still hidden: Return on spend, Best week yet, WhatsApp broadcast |
| Storefront checkout notice | composed under the phone field (Caption/12, muted) | Build: en "If you don't finish, we may text you a reminder. You can opt out any time." / bn "অর্ডার শেষ না করলে আমরা একটি রিমাইন্ডার SMS পাঠাতে পারি। যেকোনো সময় বন্ধ করতে পারবেন।" |
| Storefront `/r/{code}` | — (route handler, no UI) | Build: 303 to `/checkout` (or `/cart` when a line has an issue) with a restored copy of the cart; invalid → 303 `/` |
| Nav | Marketing children | Build: **Automations** after Campaigns (`marketing.manage`, else Forbidden state) |

## Phase 8.7 — expenses + profit after expenses (page 2:4, sections `144:41613` and `60:11810`; PHASE-8-7-CONTRACT §10)
Desktop frames only, **no** mobile frames (Q180: tiles 2-up, Add expense card collapses behind "+ Add expense" above
the list, table becomes cards, 375 px usable); states from `148:34032`. Figma items that would need data we don't have
are relabelled or hidden, never faked (Q178). Status: **In progress** (8.7 build; contract accepted 2026-11-24).

| Screen | Frame | 8.7 |
|---|---|---|
| Expenses `/reports/expenses` | `144:41614` (Main `144:41616`) | Build: Reports tab bar above (composed, "Expenses" tab last); header `144:41619` + Export CSV `144:42207` + "+ Add expense" `144:42209`; KPI tiles `144:42211`: Spent in {Month} + "n% vs {Prev}" `144:42212`, **Ads** + "n% of expenses" `144:42224` (relabelled from "Facebook ads"), Profit after expenses `144:42236` (only with reports.view + costs.view + Growth, else hidden → 3 tiles), Cost per order + "n delivered orders" `144:42250`; toolbar month Select `144:42266` + chips `144:42270`–`144:42278` (All, Ads, Packaging, Salaries, Rent & bills; **composed** Courier and Other); table `144:42315` DATE · CATEGORY (Tag) · NOTE (+ "Receipt attached", composed "Repeats monthly") · PAID FROM · AMOUNT; total row `144:42390`; Add expense card `144:42394` (Amount `144:42398`, Category `144:42405` + Paid from `144:42411`, Date `144:42417`, Note `144:42423`, receipt drop `144:42429` with copy "JPG, PNG, WebP or PDF · up to 5 MB", Repeat every month `144:42436`/`144:42440`, Save `144:42442`); By category `144:42444` (one bar per category with spend, not Figma's lumped "Other"). **Composed:** Edit expense mode of the side card (Delete, Cancel), back-dating hint under Date, Courier hint |
| Profit & loss additions | `60:12264` | Unhidden: waterfall "Ad spend" step `63:15896`, "Each ৳ 100" Ad spend row/segment `63:15965`/`63:15955`, ad-spend insight `63:15985` (copy without "Facebook", rule P87-17), per-order Ad spend row `63:16035`, daily AD SPEND column `63:16061`. **Composed:** "Other expenses" step / share row / per-order row / daily column, "৳ x before expenses" under the Net profit KPI, zero-expense hint linking to Expenses. Still hidden: Target 25 %, Schedule email, Export CSV · PDF, Money & COD and Products tabs |
| Store details currency | Settings (existing) | Build: Currency select disabled with "Locked after your first order or expense." when `region.currency_locked` (P87-18) |
| Nav | Reports | Build: Reports item visible with reports.view **or** expenses.manage; `/reports` opens the first allowed tab |

## Phase 8.8a — fake-order guard (page 2:4, section `41:12365`, frame `39:11233`; PHASE-8-8-CONTRACT §10)
Own-shop data only (P88-1): every courier-record and cross-shop element is **hidden**, never faked. Desktop frames
only; below `lg` rule cards go 1-up and tables become cards, 375 px usable; states from `148:34032` (empty "No
decisions yet — new orders will appear here."). Free plan: plan note "Fake order guard is on Starter and Growth." +
"See plans". Status: **In progress** (8.8a build; contract accepted 2026-11-24).

| Screen / element | Frame | 8.8a |
|---|---|---|
| Fake order guard `/orders/fraud-guard` | `39:11233` | Build: title + Tag "Protection on" `41:11440` ("Protection off" neutral when disabled); header buttons "Check a number" / "Block a number" open **composed** dialogs (result card styled as `29:3104`); shield hero `41:11448` with "n of 6 rules on · checking your own orders"; KPIs "Orders protected this month" `41:11456`, "Fake orders stopped" `41:11461` ("n held · n blocked · n duplicates"); "Delivery charges saved" `41:11466` → **composed** "Advance collected" (Q191); rules header + "Reset to recommended" `41:11470` (autosave + toast); six rule cards: Hold risky orders for a call (60 %), Ask for delivery charge in advance (75 %; note when no gateway), Verify new numbers with OTP (6 digits, "Uses SMS credits"), Block repeat returners (3), Catch duplicate orders (24 h), Limit orders per phone (3); Blocked numbers card `41:11630` (reason "n returns at your shop", BLOCKED BY Auto + rule / staff + role) + "View all" → composed `/orders/fraud-guard/blocked`; Recent decisions `41:11740` + "View all" → composed log page; privacy note `41:11808` ("Read how checks work" → help anchor, Q189). **Hidden**: rule "Check courier record on every order" (P88-7), rule "Block VPN and proxy checkouts" (Q190), blocked-number courier detail "Steadfast 2 · Pathao 2" |
| Orders list additions | `7:276` | Build: RISK column + RiskBadge (`guard.tier`, else `customer.risk.tier`), filter "Risk", chip "Waiting for advance"; **composed** chip "On hold · n" (`filter[guard_hold]`, `counts.held`) |
| Order detail additions | `33:3676` | Build: RiskBadge `33:3890`; advance next-step banner `33:3923` ("Confirm without advance" / "Resend link" / "Copy payment link"); Delivery record card `33:4122` with the **"Your shop" bar only** + "Block this number" (`fraud.manage`); timeline "Fraud check: Risky (58% delivered)" (`guard` event). **Composed**: StatusBadge stays "Pending" + warning Tag "Call first" / "Waiting for advance" / "Checking…" (no "On hold" status, P88-2); `call_first` banner "Held for a call — {reason}" + "Release and confirm" / "Cancel as fake". **Hidden**: Steadfast / Pathao / RedX bars, courier choice "Buyer: 3 of 5 delivered", call-outcome timeline entries |
| Modal "Ask for an advance" | `144:46570` | Build on the existing payment-link dialog + the "why" box |
| Customers additions | list / detail | Build: Risk column + filter, detail RiskBadge, "Block this number" card `64:16887` (`fraud.manage`). **Hidden**: "Delivery record across Storeplix" `64:16955` (Q23) |
| Courier pages "Fraud check" tab | `29:2562` | **Hidden** on every courier (Q195) |
| Super-admin Risk network | `39:13391` / `43:13011` | **Hidden** (Q23; cross-shop) |
| Settings → Payments "Advance payment rules" | `63:14369` | **Not built** (Q192); the guard's advance rule is the only automatic advance |
| Automations recipe "Hold risky COD orders", condition "Courier success rate", tile "Risky orders held" | Automations `140:30335` | **Stay hidden** (Q193; the guard owns holds) |
| Storefront checkout OTP + "COD not available" | — (composed, theme inputs/buttons) | Build: OTP inline under the phone field (6 boxes, "Verification code", "We sent a 6-digit code to {phone}.", "Resend code" / "Resend in 0:42", errors "That code isn't right. {n} tries left." / "Enter the code we sent."); COD disabled with "Cash on delivery isn't available for this number. Please pay online." and online preselected; daily-limit message (P88-11); bn strings in the storefront dictionary |
| Storefront checkout privacy sentence | — (composed, under the cash-on-delivery note) | Build: one fixed sentence (Q189, P88-16); the privacy page itself is merchant-written and unchanged |
| Nav | Orders children | Build: **Fake order guard** (`/orders/fraud-guard`) with `fraud.manage` |

## Phase 8.8b — suppliers + purchase orders (page Inventory `26:2146`; PHASE-8-8B-CONTRACT §10)
One stock pool: every location element ("Receive at", location selector, Warehouses tab, location text in footers) is
**hidden**, as are approval (P88B-7), email sending and the "vs last month" line (Q211). Routes under Inventory (no new
sidebar item): `/inventory/purchase-orders`, `/inventory/purchase-orders/new`, `/inventory/purchase-orders/:id`,
`/inventory/suppliers`. No mobile frames: tables become cards below `md`, the receive table stacks per line, 375 px
usable; states from `148:34032` (empty "No purchase orders yet — create one or record a quick purchase.", "No
suppliers yet"). Free plan: upgrade note (`purchasing` on Starter and Growth). Status: **In progress** (8.8b build;
contract accepted 2026-11-24).

| Screen / element | Frame | 8.8b |
|---|---|---|
| Inventory additions | `11:589` | Build: INCOMING column (`incoming`), header button "Purchase order" (→ New PO), Reorder suggestion card (when suggestions exist), movement rows "Received · PO-0012" + supplier (from the movement note/reference). **Hidden**: "Transfer stock" button, location selector. Tabs: Stock levels · Stock movements · **Purchase orders** · **Suppliers** (Warehouses, Stock count hidden) |
| Purchase orders `/inventory/purchase-orders` | `35:5619` | Build: KPI tiles Open orders / Units coming / Owed to suppliers / Late deliveries, status chips with counts, search, table (PO, supplier · items with ≤ 2 thumbnails, receiving bar, ordered, expected "· late", total, paid, status pill), Reorder suggestions card + "Create PO for n items", "+ New purchase order". **Composed**: "Quick purchase" secondary button + dialog (supplier, lines, transport, discount, payment). **Hidden**: header "Suppliers" button (the tab exists) |
| New purchase order `/inventory/purchase-orders/new` | `35:6210` | Build: supplier card (name, contact, city, "Delivers in ~n days", "n past orders", "You owe ৳ x"), Expected by, Payment terms, items table ("Last bought at", IN STOCK, unit cost, quantity, line totals), "Add n suggested", Summary with editable Transport and Supplier discount, Advance now / Pay from / On delivery (suggested from `advance_percent`; "Record advance" records a payment), info note "Stock value goes up by ৳ x when received. Cost prices update automatically.", "Save draft", "Send to supplier" (WhatsApp, PDF). **Composed**: supplier picker dialog (Change), variant picker ("+ Add product"), remove-line control. **Hidden**: Receive at, approval warning, Email channel |
| PO detail / Receive `/inventory/purchase-orders/:id` | `36:6607` | Build: header pill, Print (PDF), Record payment, progress card (received / receiving now / damaged), money summary Total / Paid / Due (hidden for `inventory.adjust`-only), Receive items table (RECEIVING NOW, DAMAGED), "Receive all remaining", footer "Adding n units to stock" / "Stock value + ৳ x · cost prices updated" / "n damaged, not added to stock", "Attach supplier invoice", "Receive n units", supplier card with Call (`tel:`) and WhatsApp (`wa.me`), payments card, history (no "Approved by"), documents (invoices + PO PDF). **Composed**: More menu (Mark as ordered, Edit, Close, Cancel, Delete draft). **Hidden**: location text |
| Suppliers `/inventory/suppliers` | `153:35999` | Build: KPI tiles Suppliers / You owe / On the way / Bought this month, table (supplier, supplies · city, products, open POs, you owe — red when overdue, last order), detail panel (contact, owed banner with overdue, payment terms, pays by, lead time, recent POs with delivery/payment pills, Record payment, New PO), "Import" (CSV). **Composed**: "+ Add supplier" form dialog, selected-row highlight, search, archive in the panel menu. **Hidden**: "vs last month" line (Q211) |
| Transfers / Stock count | `153:34425` / `153:35246` | **Built in Phase 8.8c part B** (see the 8.8c section) |

## Phase 8.8c — locations, transfers, stock count (page Inventory `26:2146`; PHASE-8-8C-CONTRACT §10)
Part A (locations + per-location stock) and part B (transfers + counts) ship as two PRs. With **one** location and no
`multi_warehouse`, every location element is hidden except the Warehouses tab (shows the one location and an upgrade
note) and, in part B, Stock count. Routes under Inventory (no new sidebar item): `/inventory/warehouses` (A),
`/inventory/transfers`, `/inventory/transfers/:id`, `/inventory/counts`, `/inventory/counts/:id` (B). No mobile frames:
tables become cards below `md`, 375 px usable; states from `148:34032` (empty "No other locations yet", "No transfers yet
— move stock between your locations.", "No counts yet"). Hidden in both parts: transfer approval (Q218), warehouse
access per role (Q119/Q226), "Lock online sales while counting" (Q222), "Record shortage as expense" (Q223), Pause (Q224),
"Scanner ready" (Q225). Status: part A **Built** (PR #17, 2026-11-25); part B **Built** (branch
`feat/phase-8-8c-transfers-counts`, 2026-11-25).

| Screen / element | Frame | 8.8c |
|---|---|---|
| Inventory location selector | `11:589` (selector `11:842`) | **A — Build when > 1 location**: "All locations" first, then each location name; with a location selected the table shows ON HAND / HELD / AVAILABLE for it (`filter[location_id]`); with "All locations" a row expands to per-location numbers (`locations[]`, composed). Movement rows show the location. Adjust dialog gains a location select (> 1 location). **B — Build**: "Transfer stock" `11:788` (opens a new transfer; shown with `multi_warehouse` and > 1 active location, hidden on Free/Starter) and movement rows "Transfer → {location}" / "Transfer ← {location}" / "Count · {name}" (from reason + reference) |
| Inventory tabs Transfers / Stock count | `11:589` (tab bar) | **Built in 8.8c part B**: tabs Stock levels · Stock movements · Purchase orders · Suppliers · Warehouses · **Transfers** · **Stock count**; Transfers hidden only for a one-location store without `multi_warehouse` (PHASE-8-8C §10); without the plan existing transfers stay listed and an in-transit one can still be received or cancelled, but "+ New transfer" / Send show the upgrade note; Stock count on every plan, also with one location |
| Warehouses tab `/inventory/warehouses` | `11:808` (tab only; **composed** — no Figma frame) | **A — Build**: cards/table with name + type tag + Default ("Online orders ship from here"), address, units on hand, stock value (`costs.view`), variants in stock; "+ Add location" dialog (name, type, address or "Use a pickup address", plan note); row menu Edit / Make default / Archive (with the `location_in_use` reasons); upgrade note on Free/Starter |
| Product editor stock field | Products (8.4 editor) | **A — Build**: the stock field edits the default (online) location; below it "+ n at other locations" with a popover listing them (> 1 location) |
| New PO "Receive at" | `35:6644` (in `35:6210`) | **A — Build when > 1 non-archived location**: location select (default location preselected; locked once the PO has a receipt) |
| Receive subtitle / footer | `36:6615` / `36:7118` (in `36:6607`) | **A — Build when > 1 non-archived location**: "Receive at {location}" and "Adding n units to {location}"; PO PDF shows the location too |
| Transfers `/inventory/transfers`, `/inventory/transfers/:id` | `153:34425` (side panel `153:35202`) | **Built in 8.8c part B** (PHASE-8-8C §10.4). **Build**: header + "+ New transfer"; KPI tiles **Drafts** (replaces "Waiting for approval"; sub "Not sent yet"), In transit ("n items · sent {relative}"), Received this month ("n items moved"), Locations; chips All / Draft / In transit / Received; table TRANSFER · ROUTE · ITEMS · STATUS · DATE (sent, else created); pills Draft (neutral), In transit (info), Received (success), "Received · n short" (danger), Cancelled (neutral); side panel From / To selects, lines with "{From} stock a → b" (red below the low-stock threshold), P88C-10 warning ("online orders may sell out" when the source is the online location), quantity inputs, **Save draft** / **Send** (draft), **Receive** (in transit: per-line received inputs, "Receive all", short shown live), "Created by {name} · {time}". **Composed**: Cancelled chip, "+ Add product" variant picker, **Cancel transfer** and Delete draft in the panel menu, full-screen sheet below `md`, empty state "No transfers yet — move stock between your locations.". **Hidden**: Reject, Approve & send, "Requested by … needs approval", "Waiting for approval" tile/chip/pill (Q218), shipping cost / carrier / tracking |
| Stock count `/inventory/counts`, `/inventory/counts/:id` | `153:35246` | **Built in 8.8c part B** (PHASE-8-8C §10.5; on every plan). **Build**: title "{name}", breadcrumb "Inventory › Stock counts · started {date} by {name}", progress card, SKU/barcode box ("Type or scan a SKU — each scan adds 1"; Enter submits; focus kept; works with a USB scanner), chips All / Not counted / Differences / Matched, table PRODUCT · EXPECTED · COUNTED · DIFFERENCE · VALUE (value `costs.view` only), "If you finish now" card (Short / Extra / Not counted yet / Net stock loss), "When you finish" card with **only** "Set uncounted items to 0", **Finish & adjust stock** (confirm dialog with the summary); completed and cancelled counts open read-only. **Composed**: counts list (name, location, status, progress, net value, started), "Start count" dialog (location, optional category, name), editable COUNTED number on click, **Cancel count** in a menu, sticky SKU box on mobile, empty state "No counts yet". **Hidden**: Pause (Q224), "Scanner ready" tag and camera scanning (Q225), "Record shortage as expense" (Q223), "Lock online sales while counting" (Q222), blind / multi-person counting |
| Invite staff / role detail "Warehouse access" | `90:26879` / `90:26913` | **Stays hidden** (Q119 deferred to POS 8.8d, Q226) |

## Phase 8.9a — SMS integration (page 2:4, section `32:5331`; page 2:5; page 5:189)
The gateway is the platform's (REVE SMS): merchants can't connect their own, so the header has **no** "Disconnect" and
"Test connection" is **Send test SMS** (to the signed-in user's phone). Credits = the plan's monthly SMS allowance first
(resets each month), then purchased credits (1 credit = 1 SMS part, never expire). Delivery reports aren't available:
the stat is **Sent successfully %**, never "Delivered %". Checkout OTP is read-only (lock + "Managed by Fake order
guard"). Bangla is UCS-2 (70 chars/part), English GSM (160), max 3 parts. Desktop frames 1440 wide; mobile frames
390 wide for Overview and SMS log only (other tabs stack below `lg`, tables become cards, 375 px usable); states from
`148:34032`. Super-admin frames use PlatformSidebar with the new nav item **Sender ID requests** (pending count).

| Screen / route | Node id | Build notes |
|---|---|---|
| SMS · Overview `/integrations/sms` | `31:5120` | Build: header card (SMS logo, Active + Messaging tags, Active since / Last SMS / "Sender: Storeplix · {ID} in review"), **Buy credits** + **Send test SMS**; tabs Overview · Templates · Sender ID · SMS log · Buy credits; Automatic messages (বাংলা / English toggle, per-event preview + "n SMS" tag + Edit + toggle; Checkout OTP read-only); Sending rules (Quiet hours, Sender name, Low-credit alert); SMS credits card ("n SMS left · ~n days", Healthy tag, **Plan allowance n of N left this month** bar + "resets {date} · used first", **Purchased credits n** "never expire", top-up packs, "Buy n credits with bKash"); This month card (Messages sent, Sent successfully %, Credits used, OTP sent) |
| SMS · Templates `?tab=templates` | `2075:50213` | Build: list of Order placed, Order confirmed, Handed to courier, Delivered, Cancelled, Payment link / advance, POS receipt — each with বাংলা + English rows, parts tag, Default / Edited, Edit + toggle; Checkout OTP locked row; **Edit template** side panel (language chips, textarea, merge-tag chips {name} {order_no} {total} {track_link} {shop} / {pay_link}, character + part counter with 3-segment bar, encoding note, phone-bubble preview with "{Shop}: " prefix, Reset to default, Cancel, Save); error state "over 3 parts" (red counter/bar, alert, Save disabled) |
| SMS · Sender ID `?tab=sender-id` | `2075:50625` | Build: Current sender card ("Storeplix" platform default + "{Shop name}: " prefix explanation + preview bubble); request status card with timeline Submitted → Pending review → Approved or rejected, "Cancel request", BTRC 7–10 working days note; "When the review is done" Approved / Rejected (reason + Request again) cards; Good to know card; request form (Sender ID 3–11 letters/numbers with counter, business name on trade licence, purpose chips, trade licence upload PDF/JPG/PNG ≤ 5 MB, ownership checkbox, Submit request) — shown when no open request or after a rejection |
| SMS · SMS log `?tab=log` | `2075:51037` | Build: phone search, Status dropdown, date range, Purpose chips (All, Order, OTP, Campaign, Automation, POS receipt); table TIME · PHONE (masked `017••••5678`) · PURPOSE tag · MESSAGE (first line) · PARTS · CHARGED FROM (Allowance / Credits / —) · STATUS pill Sent / Queued (+ reason) / Failed (+ reason); pagination "Showing 1–8 of n"; states: empty "No SMS sent yet" + Send test SMS, no-match + Clear filters, loading skeleton |
| SMS · Buy credits `?tab=credits` | `2075:51449` | Build: 3 pack cards 1,000 ৳350 / 5,000 ৳1,600 (Most popular) / 10,000 ৳3,000 (Best value) with per-SMS price and selected state, usage estimate line; Pay with bKash / SSLCommerz; Order summary (credits, price, VAT included, total, purchased credits a → b, "Pay ৳ x with {method}", paid-only-after-confirmation note); Purchase history (date, pack, amount, paid with, status Paid / Failed / Pending, invoice link); states: success "n credits added" (TrxID, purchased / allowance / total, Download invoice, Done) and "Confirming your payment…" (pending return) |
| Mobile · Overview | `2081:1197` (page 2:5) | Build: StatusBar + back header, compact header card, scrollable tabs, credits card first, This month, Automatic messages, Sending rules, sticky **Send test SMS**, MobileTabBar |
| Mobile · SMS log | `2081:1561` (page 2:5) | Build: search + Filters button (sheet with status/date), purpose chips, log cards grouped by day (masked phone, status pill, first line, purpose tag · time · parts · charged from), Load more, empty + skeleton states |
| Super admin · Sender ID requests `/sender-ids` | `2087:7872` (page 5:189, section `31:6763`) | Build: tabs Pending review / Approved / Rejected / All with counts, search shop or sender ID, table MERCHANT · REQUESTED ID · PURPOSE · SUBMITTED · DOCUMENTS (licence link) · STATUS pill + chevron; row opens the drawer; nav item "Sender ID requests" with pending badge |
| Super admin · Review drawer | `2095:8693` (drawer `2095:8922`) | Build: header ID + Pending pill + shop · domain · plan; Request details, automatic checks, licence file (Open), "Before you approve" steps (register with REVE first), reject reason chips + textarea (required to reject, shown to the merchant), footer "Logged as {admin}" + **Reject** / **Approve**; both write `audit_logs` |
| Super admin · Merchant detail "Adjust credits" | `33:4851` (button `2095:9090` in Usage card `33:5121`) | Build: ghost "Adjust credits" on the SMS credits row; sub-line "n% of plan allowance used · n purchased credits" |
| Super admin · Dialog · Adjust SMS credits | `2095:7966` (dialog `2095:8345`; section `49:7264`) | Build on the Suspend dialog pattern: Grant / Deduct option cards, Credits (1–100,000), Reason required (Service issue, Payment fix, Promotion, Correction), Note for the audit log (required, ≥ 10 chars; merchant sees the reason, not the note), "After this change" preview (Purchased credits a → b with ±n, Plan allowance "not changed", Total SMS left), footer "Logged as {admin} · saved to the audit log" + Cancel / **Apply**. **Composed**: Deduct state (label "Credits to deduct", red delta, error "Can't go below 0 — the shop has n purchased credits.") |

## Platform SMS provider (super-admin) (page 5:189, section `49:7270` Settings)
SMS that **Storeplix** sends to merchants: registration (welcome, phone verification), invoice & billing (invoice
issued, payment received, payment due/failed, plan expiring), promotional broadcasts, and login & security (sign-in
code, 2-step code). Merchant-to-customer SMS stays per shop (Phase 8.9a). The frames are copies of the Settings shell
`46:6794` (PlatformSidebar, settings nav with **SMS provider** selected, page header "SMS provider") with a tab bar
cloned from merchant detail `33:5075`. Route `/settings/sms` with `?tab=provider|messages|broadcasts|log`; super admin only,
every change writes `audit_logs`. They replace the **SMS gateway** card in `46:6794` (that card is outdated: it shows SSL
Wireless/Alpha, and REVE is now primary). Masked sender ID review lives in `/sender-ids` (8.9a). Delivery reports aren't
available, so "Delivery rate by operator" in Integration health `41:11082` stays hidden: show "accepted by gateway" only.
Announcements `39:15775` (SMS channel `42:3989`, KPI `41:12391`) keeps working; its SMS channel must use the same
promotional rules as Broadcasts. Bangla text uses Inter fallback, so use "." rather than "।" in the designs. States come
from `148:34032`.

| Screen / route | Node id | Build notes |
|---|---|---|
| Provider `/settings/sms?tab=provider` | `2098:8460` | Build: **SMS gateway** card (Connected pill, **Send test SMS** to the signed-in admin's phone); REVE SMS tile (Active, account, "accepted by gateway (24 h)", last send, Manage); **failover slot** (dashed, "Not set", "Add failover", e.g. SSL Wireless, used after 3 failed batches); **API credentials**: API key and secret as masked, locked fields with last 4 only + **Rotate** (write-only, never returned by the API, "Last rotated … by …"), Account ID, endpoint (HTTPS); **Sender IDs**: default "Storeplix" (Approved) and promotional mask "SPX Offers" (Approved); Discard / Save changes. **Gateway balance** card (৳ balance, ~parts, days left, 7-day spend, Low pill, warning banner below the threshold, alert threshold field, alert channels toggles, "Open REVE portal"; balance can't be bought here). **Recent errors** table (time, error code + detail, message type, masked phones/count, result pill) + "View SMS log" |
| Message types `?tab=messages` | `2098:8963` | Build: KPI strip (sent this month, codes, promotional, cost); four group cards, each with a meta bar (sender, route, rate limit) and event rows (name, trigger, parts tag, বাংলা + EN preview, Edit + toggle). **Registration**: Welcome; Phone verification code (lock, **Always on**, View only). **Invoice & billing**: Invoice issued, Payment received, Payment due or failed, Plan expiring. **Login & security**: Sign-in code and 2-step code (lock, Always on, text not editable); New sign-in alert (editable). **Promotional**: rules box (opt-out honoured, 9 AM–9 PM quiet hours, promotional mask only, automatic STOP footer counted in parts, 2 per merchant per week), Broadcasts (→ Broadcasts tab), Trial ending offer, Win-back (off) |
| Template editor (drawer) | `2098:9466` (drawer `2101:9413`) | Build on the merchant Templates editor pattern (`2075:50213`): title + group pill, event + trigger, বাংলা / English chips, textarea with highlighted merge tags, insert chips `{merchant_name}` `{store_name}` `{invoice_no}` `{amount}` `{due_date}` `{plan}` `{link}` (`{otp}` only in locked templates), character count + "n SMS parts" + 3-part segment bar (Unicode 70 / GSM 160, max 3 parts), preview phone bubble with sample data, "Send test to me", footer **Reset to default** / Cancel / Save template. Locked templates open read-only (no Save). Over-3-parts error: reuse the 8.9a error state |
| Broadcasts `?tab=broadcasts` | `2098:9969` | Build: KPI strip (broadcasts this month, sent successfully %, opted out, spend); **New broadcast** card (Promotional route pill; internal name; message with বাংলা + English versions both required, merge tags, **locked STOP footer** "STOP লিখে 16xxx-এ পাঠান", counter incl. footer); **Audience** radio cards All merchants / By plan / By status / Trial ending (7 days) + sub-chips with counts; skipped note (opted out, no verified phone); **When**: Send now / Schedule + date + time (GMT+6, 9 AM–9 PM only); **Estimate** (recipients, parts per SMS, total parts, cost, gateway balance after, warning colour if below alert); Send test to me / Save draft / **Review and schedule**. **Past broadcasts** table with All/Scheduled/Sent/Drafts chips (name + author, audience, sent/scheduled, recipients, sent OK, failed, status) + pagination. A scheduled broadcast can be cancelled until it starts sending (composed row menu) |
| Dialog · Confirm broadcast | `2103:9134` | Build: summary (sender, recipients, skipped, parts, cost, balance after), checks list (quiet hours, STOP footer, opt-outs, weekly cap), required acknowledge checkbox, "Logged as {admin}", Back / **Schedule for {date}** ("Send to n merchants" for Send now) |
| SMS log `?tab=log` | `2098:10472` | Build: search phone or shop, Status dropdown, date range, Type chips (All, Registration, Invoice & billing, Promotional, Login & security), Export CSV (masked); table TIME · PHONE (masked `017••••5678`) · MERCHANT · TYPE pill · MESSAGE (one line) · PARTS · STATUS (Sent / Queued / Failed). **OTP and verification bodies are never shown or stored in readable form**: show the lock and "Code hidden", also in CSV. Pagination; states: empty "No platform SMS yet" + Send test SMS, no-match + Clear filters, loading skeleton |

## Super admin · My profile (page 5:189, section `49:7270` Settings)
The signed-in staff member edits their own account. A copy of Settings – General `45:5681`: PlatformSidebar with no nav
item selected (reached from the user card at the bottom of the sidebar, shown highlighted), page header "My profile" +
"View my activity" (audit log filtered to the actor), and a left nav with Profile / Password / Two-step verification
(anchors on one page). **Design only, not scheduled in a phase yet.** States come from `148:34032`.

| Screen / route | Node id | Build notes |
|---|---|---|
| My profile `/account` | `2107:9179` | **Profile** card `2107:9223`: role pill, photo (initials until uploaded; Upload photo / Remove), Full name, Role (locked, changed in Team & roles), Email (new address works only after its confirmation link), Mobile phone (+880; used by "Send test SMS" and sign-in alerts), "Last changed by …", Discard / Save changes. **Password** card `2108:9326`: Current password, New + Confirm (≥ 10 chars with a number, checked against leaked passwords), "Updating it signs you out of every other device", **Update password**. **Two-step verification** card `2108:9428`: Authenticator app (On; **Set up again**, the old app keeps working until the new one is confirmed) and Recovery codes (n of 10 left; **Generate new codes**); both ask for the password and a current code. Every change writes `audit_logs` |
| Provider · not configured `?tab=provider` (no gateway) | `2111:9331` | Build: red banner "No SMS provider — sign-in codes will fail" (phone sign-in and phone verification blocked; registration and billing queued; promotional paused); empty state "Set up an SMS provider" + **Configure provider** (primary) + "Read setup guide" + 3 prerequisites; "What's waiting" table per message type (queued / failed / paused, what happens on activation; queued > 24 h dropped and logged as failed). Login codes are never queued |
| Configure provider · 1 Choose | `2112:9494` (drawer `2112:9749`) | **Pattern: full-height 520 px right drawer with a 4-step stepper** (same as Add merchant `46:6195` and Invoice drawer `36:1996`; overlay 0.48), opened from "Configure provider" and "Add failover". Build: radio cards REVE SMS (Recommended), SSL Wireless, Alpha SMS, BulkSMSBD, Other (HTTP API, dashed); each has a logo placeholder, BTRC-approved pill, list price per SMS part (masking / non-masking) and Masking / DLR / Unicode features (✓ or "No …"); DLR info banner. Footer "Logged as {admin} · saved to the audit log", Cancel / Next. Prices are config, not hard-coded |
| Configure provider · 2 Credentials | `2112:9905` (drawer `2112:10160`) | Build: selected provider + Change; info banner (write-only, stored encrypted, only the last 4 shown, "Paste from the provider portal"); fields depend on the provider; REVE: API key (masked, "Pasted"), API secret (write-only, show/hide while typing only), Account ID, API endpoint (**https only**: error "Use an https:// address."), read-only DLR callback URL with copy. Other (HTTP API) adds method, body format and field mapping (composed). Back / Next |
| Configure provider · 3 Route & senders | `2113:9852` (drawer `2113:10107`) | Build: role Primary / Failover radio cards; message-type checkboxes (Registration, Invoice & billing, Login & security, Promotional); default sender ID select from the provider's approved list ("Approved"), promotional mask select or typed ("Pending BTRC" → promotional SMS paused until approved); rate limit SMS / minute (codes always first). Failover rules (shown when role = Failover): switch after n failed batches or an n s timeout; switch back after 5 min without errors |
| Configure provider · 4 Test & activate | `2113:10237` (drawer `2113:10492`) | Build: test phone (admin's own, masked, editable) + Send test; result success card (latency, parts, balance fetched, message ID, delivery report); "When you activate" (codes switch at once, queued SMS move and send oldest first, > 24 h dropped, promotional waits for the mask); warning that Activate needs typed confirmation. Footer Cancel / Back / **Activate {provider}** (opens the dialog below). Test states: Testing `2113:10584` (spinner, Next disabled), Failed `2113:10589` (error code + message, **Check credentials** → step 2, Try again) |
| Dialog · Activate primary provider | `2114:10581` | Build (also used when replacing the primary): what changes (types, default sender, queued SMS move, old primary becomes failover), "Keep {old} as the failover" checkbox, **type the provider name to confirm** (Activate disabled until it matches), Cancel / Activate. First activation hides the "replaces" lines |
| Dialog · Remove provider | `2114:10634` | Build (failover only): what happens (no automatic switch-over, credentials deleted, history kept), type the name to confirm, Cancel / **Remove provider** (danger). The primary can't be removed: make another provider primary first |
| Manage provider (edit) | `2114:10202` (drawer `2114:10458`) | Build: opened from "Manage" on the Provider tile; the same form, prefilled, no stepper: header with logo, Active + Primary/Failover pills, connected since / last test; Credentials (API key masked + Rotate; API secret in **rotate** state: paste new value, "Cancel rotate", test with the new secret before saving, old secret stays active until then); Account ID, endpoint, DLR URL (copy); Route & senders (message-type chips, senders, rate limit; role changes only by making another provider primary); last test + Send test SMS; Cancel / Save changes. A failover's Manage drawer adds "Remove provider" (opens the dialog) |

## Phase 8.8e — Inbox (page 2:4, section `141:48129`; page 2:5; page 1:9207)
One merchant inbox for customer conversations from the **website chat widget**, **order-page messages** and **email
replies**. Each conversation has a linked customer and order, an assignee, a status (Open / Pending / Closed), internal
notes, saved replies and attachments (JPG/PNG/PDF ≤ 5 MB). The sidebar **Inbox** item shows the unread count. The
existing frames (`141:48130` AI order draft, `166:35920` order created, `167:36176` Instagram comment, `172:37079`
WhatsApp chat, `168:36454` connect channels, `169:36693` Quick replies drawer) show Messenger / WhatsApp / Instagram as
live channels with AI order drafting: those are **not** in 8.8e scope unless the PO pulls them in (Q1). The new frames
copy the same shell (Sidebar, TopBar, 3-column card: list 320 · thread · side panel 360) and sit to the right of them
in the section. "Quick replies" in the old frames = **Saved replies** (one term in UI and API). Composer: **Reply** /
**Internal note** toggle (notes are staff-only, warning-bg), saved-reply chips, `/` to search saved replies,
paperclip + image. States come from `148:34032`. New icons: `icon/mail` `2117:570`, `icon/paperclip` `2117:573`
(Components icon grid `4:3`); storefront `Icon/ChatCircleDots` `2124:10686`, `Icon/Paperclip` `2124:10692`,
`Icon/PaperPlaneRight` `2124:10698` (icon set `1:9339`).

| Screen / route | Node id | Build notes |
|---|---|---|
| Inbox · conversation `/inbox?c=<conversation>` | `2118:51165` | Build: header "Saved replies" + "Connect a channel"; list: search, status chips Open · n / Pending · n / Closed, "Mine & unassigned" + "All channels" dropdowns, rows (avatar, channel icon globe = website chat, bag = order message, mail = email; name, "· GS-xxxx" when linked, time, preview "· assignee" or "Unassigned", unread badge); thread header (avatar, name, channel + source page, more); **action bar**: assign dropdown (avatar + name), status pill, **Mark pending**, **Close**; messages bottom-anchored: product context card, system rows (assigned / closed), shop bubble with photo, customer bubble with PDF card (download), internal note; composer. Side panel **Customer**: name, since, phone, email, address, buyer-risk box, **Linked order** card (no., time, payment pill, item, advance/COD split, total, View order, "Change"), Past orders (no. link, date, amount, status tag), Conversation (channel, started, first reply, signed in / verified phone), View customer |
| Assign menu | `2121:51432` (menu `2121:51932`) | Build: popover under the assign dropdown: search team, Unassigned ("back to the shared queue"), staff with role + open count, check on current, note "Only staff with the Inbox permission are listed. The new assignee is notified." Assigning writes a system row in the thread |
| Closed conversation | `2121:51977` | Build: Closed chip selected, rows "Closed by {staff} · …", neutral **Closed** pill + **Reopen**, system row "{staff} closed this conversation", notice "Closed. If {customer} writes again it reopens and goes back to {assignee}. Replying here reopens it too.", success toast "Conversation closed. Showing the next open chat in 5 s." + **Undo** |
| Loading | `2122:51964` | Build: skeleton rows in the list (avatar circle + 2 bars), skeleton thread header, bubbles (left/right) and composer, skeleton side panel; header and chips stay live |
| Error | `2122:52543` | Build: list error "Couldn't load conversations" (danger circle + alert icon, "Your messages are safe. We'll try again in 30 seconds.", **Try again** + Status page); thread "Select a conversation"; side panel hidden. Failed send in a thread: see mobile `2124:1509` ("Not sent · Tap to retry", danger border) |
| All caught up / no selection | `2122:53073` | Build: Open · 0, success circle "All caught up", "No open conversations. n are pending — waiting on the customer." + **View pending**; thread "Select a conversation" + tip "type / in the reply box to insert a saved reply" |
| Empty (first run) | `2123:52602` | Build: "No conversations yet" — channel cards **Website chat** (On, "Live on {domain}", Preview on your shop), **Order messages** (On, See an example), **Email replies** (On, forwarding address, Copy address); line "Selling on Facebook, WhatsApp or Instagram too? Connect a channel…" (later phase) |
| Saved replies `/inbox/saved-replies` | `2123:52877` | Build: header Back to Inbox / **New reply**; list card: search, chips All · n / Shown as chips · n / With attachment · n, rows `Inbox / Quick reply row` (`169:36674`: drag handle, title, `/shortcut`, message, "Used n×", edit); edit card: title, shortcut, message with insert chips `{customer_name}` `{delivery_inside}` `{order_total}` `{payment_link}`, **attachment** (image or PDF ≤ 5 MB, optional), toggles "Show as a chip above the reply box" and "Suggest when a customer asks about delivery", Delete reply / Cancel / Save reply. Replies are shared by the whole team |
| Mobile · Inbox list | `2124:1335` (page 2:5) | Build: StatusBar, app bar "Inbox" + "n unread · n open" + saved-replies icon, search, scrolling chips, rows (avatar 44, channel icon, name, time, preview, unread badge, "Assigned to {staff}" / "Unassigned" in warning), MobileTabBar (More active; Inbox is reached from More) |
| Mobile · Inbox thread | `2124:1509` (page 2:5) | Build: back + avatar + name + "Website chat · GS-xxxx" + more; action bar (assign, status pill, Close); linked-order strip (no., total, payment pill, "Customer ›" opens the side-panel content as a full page); bottom-anchored messages incl. photo, PDF, internal note, failed send; composer (Reply / Internal note, chips, paperclip, image, Send); no tab bar |
| Storefront · chat widget closed | `2125:9509` (page 1:9207) | Build: launcher pill "Chat with us" (bg/brand, ChatCircleDots) bottom-right 32 px, unread badge, dismissible teaser "Questions about sizes or delivery? We reply in minutes." |
| Storefront · chat widget open | `2125:9736` | Build: 380 px panel (BG/Elevation/e3, radius 14): navy header with Logo/Mark, shop name, "Replies in a few minutes · {hours}", close; "Asking about {product} · price" context card (on product pages); guest form Your name, Mobile number ("We text you when we reply"), Message, "Add a photo or PDF · up to 5 MB", **Send message**, privacy line; launcher turns into a close button. Signed-in customers skip name/number |
| Storefront · chat widget sent | `2125:10004` | Build: context card, shop greeting, customer bubble "Sent · {time} ✓", confirmation "Thanks, {name}! We usually reply in a few minutes, and we'll text 017••••5678 when we do.", typing row, composer (paperclip, input, round send) |
| Storefront · chat widget mobile | `2126:10484` | Build: full-width bottom sheet (top radius 14) over a 0.48 bg/inverse scrim; same content as open |
| Storefront · order page Messages | `2126:10642` (copy of `1:12706`) | Build: **Messages** card in the right column, replacing the "Problem with this order?" link: "Replies in about an hour", thread (shop bubble bg/sunken, customer bubble bg/brand + "Seen"), photo attachment, textarea, "Attach photo or PDF", **Send**, note "We also text you when the shop replies. Messages stay with this order." On mobile `1:12817` the card stacks under Delivery (not drawn) |

## Phase 8.9 — Help center (page 2:4, section `71:21271`; page 2:5; page 5:189)
Merchant help lives under **Help & support** (sidebar link `86:24820` in Sidebar `9:767`, bottom of the nav). Guides are
written by Store Plix staff in the super-admin app; every article has an **English and a বাংলা version** sharing one slug
(Bangla text uses Hind Siliguri / the `Bangla/*` text styles). The language toggle on an article is separate from the
app's EN/বাং switch; a missing Bangla version falls back to English with a note. One store per tenant (Q6): tickets attach
the tenant's shop automatically, so the form asks only for an optional **related order**. Desktop frames 1440 wide;
mobile 390 wide for Help home and Article only (search, tickets and the contact form stack below `lg`, tables become
cards). States: Help states board `2130:965` plus the shared `148:34032`. Super-admin frames use a detached
PlatformSidebar with the new nav item **Help articles** (after Support tickets), same pattern as Sender ID requests.

| Screen / route | Node id | Build notes |
|---|---|---|
| Help center home `/help` | `71:21272` | Build: title + English / বাংলা toggle, purple hero "Hi {name}, how can we help today?" with search + Search button and Popular chips, Browse by topic (Topic card `71:24258` × 8 with article counts, "All n articles"), Popular this week (Article link `71:24265`), Talk to us card (Live chat, Call, WhatsApp, **Email & tickets → New ticket**). **Not in 8.9 unless PO says so**: status strip (needs a status source), Video tutorials, Ask Storeplix AI, Setup checklist (exists elsewhere) |
| Search results `/help?q=` | `2130:463` | Build: breadcrumb, search bar (query, Clear, Search), Language chips Both / English / বাংলা, "n results for “q”" + topic chips with counts, rows = **Help / Search result** `2130:451` (title, snippet, topic tag, language tag, read time) → article, "Showing n of m" + Show more; aside "Didn’t find your answer?" (**Contact support** opens the New ticket modal, Start live chat), Popular searches chips, Search tips. Bangla and English both searched; no-results state in `2130:965` |
| Article `/help/articles/:slug` | `71:21665` | Build: breadcrumb (Help center › topic › sub-topic), topic tag + "Updated {date} · n min read", English / বাংলা toggle, title, intro, info callout, numbered steps with screenshots, warning callout, **Was this article helpful? Yes / No** + "n sellers found this helpful", On this page (anchor list), Related articles, Still stuck card (Start live chat, **Create a ticket**). "No" opens the reason card in `2130:965`; "Yes" shows the thanks banner. One vote per member per article (changeable) |
| My tickets `/help/tickets` | `71:22058` | Build: header + Help center / **+ New ticket**; stats Open / Waiting on you / Solved this month / Avg. first reply; tabs All / Open / Waiting on you / Solved with counts; search "tickets or T-number"; table TICKET (T-number, subject, category · opened) · RELATED ORDER (link) · PRIORITY tag · STATUS pill · LAST REPLY (avatar + time) · chevron; reply-time footer; empty / error states in `2130:965`. CSAT "Rated 4.9 / 5" only once ratings exist |
| Contact support (New ticket modal) | `75:22948` (modal `75:23121`) | Build: Category select, Subject, **Related order (optional)** searchable picker (GS-number, customer, amount, status), "What happened?" textarea, **Attachments** (PNG, JPG, PDF ≤ 10 MB, drop zone + file rows), Priority chips (Urgent note "reply within 30 minutes"), Cancel / Submit ticket. The shop is attached automatically (no store field). Opens from Help home, search aside, article "Create a ticket" and My tickets. Sent / failed banners in `2130:965` |
| Ticket thread `/help/tickets/:id` | `71:22844` | Build: header T-number + subject + status; thread (merchant / staff messages, attachments, system events "picked up", "marked Solved"); rating card after Solved (1–5 + optional comment); reply box (attach files or an order) — replying to a Solved ticket reopens it; side panel Ticket details (category, priority, status, assigned to, first reply, resolved in), Related order card, Your shop, "Shared with support" access note, Files |
| Help states | `2130:965` | Build: loading skeleton (articles / tickets), "Couldn’t load your tickets" (Try again, Email us), search no results "No guides match “q”" (Contact support), article 404 "This guide was moved or unpublished" (Help center, Search guides), "No tickets yet" (New ticket, Browse guides), "Was this helpful? → No" reasons (Steps didn’t match my screen / Hard to follow / Out of date / Not my question + optional note, Send feedback); banners: offline, thanks for feedback (Undo), "Ticket T-n sent" (View ticket), "Couldn’t send your ticket" (Try again — text and files kept) |
| Mobile · Help home | `2131:1440` (page 2:5, section `30:3011`) | Build: StatusBar + back app bar "Help center", purple hero with search + scrolling popular chips, system status row, **My tickets** row (counts + "Reply needed" tag), Browse by topic list rows (icon, name, n guides), Popular this week (Article link), Talk to us (Live chat / Call / Email & tickets), sticky **Contact support**, MobileTabBar (More active) |
| Mobile · Article (বাংলা) | `2132:55211` (page 2:5, section `30:3011`) | Build: app bar "Help center · {topic}", article card with topic tag + updated/read time, English / বাংলা chips (বাংলা shown), title, intro, collapsible "এই পাতায়" (on this page), info callout, numbered steps, warning callout; "এই লেখাটি কি কাজে লেগেছে?" হ্যাঁ / না + count; related guides; still stuck card; sticky **Live chat** + **Contact support** |
| Later (not 8.9 unless scoped) | Live chat panel `71:23630` (widget `77:23297`, launcher `77:23376`), What’s new `71:23237` | Live chat needs an agent console and staffing hours; What’s new is a changelog feed — record in OPEN-QUESTIONS |
| Super admin · Help articles `/help-articles` | `2134:10410` (page 5:189, section `49:7267`) | Build: header + Categories / **New article**; stats Published, Drafts, Missing বাংলা, Found helpful % (30 days); tabs All / Published / Drafts / Missing বাংলা with counts; search title, slug or keyword; chips Category, Language, Sort; table TITLE (+ `/help/articles/{slug}`) · CATEGORY · LANGUAGES (EN + বাংলা tags, amber "বাংলা missing") · STATUS pill (Published, Draft, Scheduled {date}, Archived) · HELPFUL (% · votes, amber under 70 %) · UPDATED (date · author) · chevron; pagination. Nav item "Help articles" |
| Super admin · Article editor `/help-articles/:id` (`/help-articles/new`) | `2134:66712` (page 5:189, section `49:7267`) | Build: breadcrumb, "Edit article" + status pills (Published, Unpublished changes), "Draft saved … · last published … by …", Preview as merchant / **Publish changes**; language tabs English / বাংলা (+ "Both languages complete"); Title, Slug (shared), Summary (≤ 160, shown in search); editor with Write / Markdown / Preview modes, toolbar H2 H3 B I list steps link image callout, image block with alt text, word count + read time, "No scripts or embeds" (sanitized rich text only, rule 7); aside: **Publish** (Status, Visible to, "publish only when English and বাংলা are both filled"), **Category & search** (category select, bn/en keyword chips), **Related articles**, **Feedback** (yes % and top "No" reasons), **Archive** (danger; old links show the 404 state). Publish, unpublish and archive write `audit_logs` |
| Super admin · Support tickets `/support` | `39:15432` (section `49:7267`) | Already designed (8.1 "Later"): inbox with SLA, thread with internal notes and macros, merchant context panel. Reuse; do not redraw. The merchant ticket screens above are its counterpart |
| Components | Help / Topic card `71:24258`, Help / Article link `71:24265`, **Help / Search result** `2130:451` (new; props Title, Snippet, Read time; nested Topic + Language tags), in Help · Local components `71:24027` | Reuse |
## Phase 8.9 — Integrations (payments, tracking, marketing, AI) (page 2:4, section `32:5331`; page 2:5)
Designed 2026-11-28; not scoped (8.9 row: "Scoped after PO confirms"). The new desktop frames sit in the same row as the
existing ones, to the right of SMS · Buy credits (section widened to x 14140–27560). All of them reuse the integration
detail shell from `28:2152` / `31:5120`: Sidebar, TopBar, breadcrumb, a header card (64 logo tile, title, status and
type pills, description, three meta items, secondary and primary buttons, red **Disconnect** link), a tab row, a 760 px
left column and a 340 px right column. They use only file tokens (`surface/*`, `text/*`, `status/*`, `brand/*`), the
text styles and Elevation/1. The ৳ glyph is set in Hind Siliguri SemiBold, as on bKash `152:35101`.

**Rule 7 (no merchant JavaScript)** shapes every tracking screen. Pixels and tags take **IDs and tokens only**, and
there is never a script or HTML box. Storeplix loads each platform's official pixel (Meta, GA4 gtag, TikTok) itself,
from a fixed template, with the merchant's ID. If someone pastes code, the field shows the error "This looks like code.
Paste only the Pixel ID …" (TikTok `2133:53731`, right column). **GTM is server-container only.** A web container
(gtm.js) would run any tag the merchant adds, so it is rejected with "Use a server container". Storeplix forwards
events from its server to the merchant's tagging server URL. Google site verification is a meta tag that Storeplix
writes itself, so nothing is pasted. Purchases are sent from the server when the order is confirmed (the same rule as
Meta `28:2152`). Browser and server copies share one event ID. Phone and email are SHA-256 hashed. Every connect,
disconnect, token change and feed connection writes `audit_logs`. Tokens are encrypted, shown masked (last 4 characters)
and never logged.

| Screen / route | Node id | Build notes |
|---|---|---|
| Google Analytics 4 · Overview `/integrations/ga4` | `2132:53511` | Header: GA4 logo, Connected + Analytics pills, Open Google Analytics / **Send test event**, Disconnect. Tabs: Overview · Events · Test & verify · Settings. Measurement ID (`G-…`, Copy) + Measurement Protocol API secret (masked, Show), web data stream, currency (read-only BDT) and a dedup banner. "Ecommerce events · last 7 days" table (page_view, view_item, add_to_cart, begin_checkout from the browser; purchase and refund **server only**). Tracking settings: Send purchase when (Order is confirmed), Send refunds, Wait for cookie consent, Include delivery charge. Right column: Connection check (Verified, with ok/warn rows), Last 30 days, tip "IDs only, no code box" |
| TikTok Pixel + Events API · Connect `/integrations/tiktok` | `2133:53731` | **Not-connected and connect flow** (the pattern for every pixel). Header: Not connected, Open TikTok Events Manager, no Disconnect. Tabs: Set up · Events · Settings. Three steps (done / current / to do): Pixel ID (validated, "Found · {pixel name}" pill), Events API access token (paste, stored encrypted), test event code + **Send test event**; info banner "Only IDs and tokens are accepted …"; Cancel / **Connect TikTok**. "Events we’ll send" preview table (ViewContent, AddToCart, InitiateCheckout browser + server; PlaceAnOrder, CompletePayment server). Right column: Before you start checklist, **pasted-code error state**, tip "Why no code box?" |
| Google Tag Manager (server) `/integrations/gtm` | `2133:54292` | Connected and **Server-side** pills. Server container ID, Tagging server URL (HTTPS only, Edit), "Events are sent as GA4 events · G-…", server health and a reachability banner. "Web containers aren’t supported" card (By design pill) explains rule 7 and shows the rejection message. Forwarding log · last hour (time, event, page or order, HTTP response, Delivered / Retrying n of 5). Forwarding settings: events to forward, hashed phone and email, retry for 24 h. Right column: Last 24 hours, Connection check, tip |
| Meta Pixel + CAPI · Test events `/integrations/meta-pixel?tab=test-events` | `2134:64916` | Same header as Overview `28:2152`; **Test events** tab active. "Test your setup" steps: test event code (Copy) + **Open shop in test mode ↗** (signed preview link that carries the code, 30-min window, "Test mode on · n min left" pill); place a test order (tagged Test, never sent to a courier, left out of reports); check results. "Test events received" live table (time, event, Browser / Server, event ID, Received / **Deduplicated**), refreshed every 5 s. Failure example banner (expired CAPI token). Right column: checklist 5 of 5, test order details, tip |
| Facebook & Instagram catalog · Overview `/integrations/meta-catalog` | `2134:65506` | Breadcrumb **Sales channels** (desktop list `14:980` already has the chip). Meta logo, Connected + Product feed pills, Open Commerce Manager / **Sync now**, Disconnect. Tabs: Overview · Products · Sync history · Settings. Catalog connection: Catalog ID, Business, Sync (Catalog API, hourly; price and stock within 15 min), BDT + English, and an in-sync banner. Sync history (Scheduled / Price change / Full; Done / Failed with reason). Products with issues (issue + fix link to the product editor). Catalog settings: products to include, hide sold-out, use sale price, default brand. Right column: Products in catalog (live of total, bar, approved / in review / with issues / not sent), Last 30 days, tip "Orders stay on your shop" |
| Facebook & Instagram catalog · Disconnect dialog | `2135:55626` (dialog `2135:55831`) | Steadfast dialog pattern `32:4182` over the catalog frame: what stops (hourly sync, price and stock updates, new product tags, ads keep the old prices), "Products already in your Meta catalog stay there. Storeplix deletes its access", type **DISCONNECT** to confirm, Keep connected / **Disconnect** (danger). Use the same dialog for every integration in this section |
| Google Merchant Center · Overview `/integrations/google-merchant` | `2134:66100` | **Needs attention** state. Brand "G" text tile (no Google Merchant logo asset in the file). Account card with a warning banner (website not claimed; Storeplix adds Google’s verification meta tag), Merchant Center ID, website, country and currency, language; **Verify and claim website** (the shop must be published, not Coming soon). "Product issues from Google" (issue, products, Limited reach / Disapproved impact, fix link). Sync history. Feed settings: products to include, condition, out-of-stock handling, sale price. Right column: Product status (approved of total, warning bar, counts), free listings over 30 days, tip "Verification without code" |
| AI product photos · Overview `/integrations/ai-photos` | `2135:55033` | Brand "AI" tile, On + AI tool pills, Edit photos in bulk / **Try on a photo**, "Turn off" in place of Disconnect. Tabs: Overview · Photo history · Settings. "Try it" before/after (empty photo placeholders until real assets exist), background chips (Studio white selected), "the product itself is never redrawn", Try another background / **Save to product**. Recent photo edits table (credits; Saved / Check edges / Undone / Failed · free). Photo settings: AI provider (Storeplix AI, or your own OpenAI or Gemini key), default background, auto-edit new uploads (off), keep originals 30 days. Right column: AI credits shared with Claude `31:5788` (resets monthly), photo rules, privacy tip |
| Nagad · Overview `/integrations/payments/nagad` | `2134:67228` | Copy of bKash `152:35101` with Nagad logo and copy. Merchant ID, Merchant private key (masked), Callback URL, Merchant number, Sandbox / Live, and a "test payment and callback verified" banner. Checkout options: Nagad wallet, remember number, refunds; Pre-authorise advance and Agreement checkout are greyed and turned off ("Not offered by Nagad yet"). Checkout behaviour, Recent payments, This month, Settlement, Paid with, Onboarding papers. Paid only after server-side callback verification (rule 8) |
| Mobile · Integrations list `/integrations` | `2136:1866` (page 2:5) | Shell from `2081:1197`: StatusBar, back app bar "Integrations", MobileTabBar (More). Search field, chips that scroll sideways (All · n first, ink-filled), groups as list cards: logo 40, name, status pill + one line, chevron when connected or **Connect** (sm, primary) when not; "Show n more" row per group. Groups: Couriers, Payments, Marketing & tracking ("IDs and tokens only"), Sales channels (Facebook & Instagram catalog, Google Merchant Center), Messaging (SMS Active), AI for growth (Claude, AI product photos), then the ink Developer banner |

Existing frames this phase builds on: SSLCommerz `28:1417` (also covers card payments), bKash `152:35101`, Meta Pixel +
CAPI Overview `28:2152`, Claude `31:5788` (product descriptions, replies, order from chat). Not designed: Mailchimp or
other email-tool sync (8.5 campaigns already send email), OpenAI / Gemini detail (use the Claude `31:5788` layout with
"Bring your own API key"), EPS / aamarPay / PayStation (use the Nagad layout), the Events and Settings tabs of each
pixel (the Overview frames cover their content), and mobile detail frames for these integrations (they stack below `lg`,
like 8.9a). Empty, loading and error states come from `148:34032`.

## Phase 8.9 — Integrations, part 2 (page 2:4 section `2145:62690`; page 2:5 section `30:3011`)

New desktop states sit in a new section, `2145:62690` "Integrations · Phase 8.9 states", directly below `32:5331`
(x 4800, y 41390). `32:5331` couldn't grow downwards without moving the Developer, Staff and Settings sections, so
those were left where they are. Every frame is a copy of an existing 8.9 frame (same shell, tokens, text styles and
components: Button `3:19`, Chip `39:4594`, Toggle `21:202`).

**Secrets are write-only.** A stored secret (API secret, access token, private key) is shown masked with only the last 4
characters, a lock icon and a **Replace** link (never Show or Copy). Under the field: "Write-only, last 4 shown ·
replaced {date}". Replace opens an empty paste field. The old value keeps working until the new one is tested and
saved (the same as the 8.9b SMS provider Rotate pattern `2114:10458`). This is now applied to GA4 `2132:53511` (Measurement
Protocol API secret) and Nagad `2134:67228` (Merchant private key `••••7Kd2`). TikTok `2133:53731` (connect step:
paste field only), GTM `2133:54292`, Meta test events `2134:64916`, catalog `2134:65506` and Google Merchant
`2134:66100` show no stored secret, so they didn't change.

| Screen / route | Node id | Build notes |
|---|---|---|
| Meta Pixel + CAPI · Events `/integrations/meta-pixel?tab=events` | `2139:56806` | **Events** tab active. "Event log · last 24 hours" + Export CSV (masked). Filters: search event ID or order no., Event: All, date range; chips All · n / Deduplicated · n / Server only · n / Errors · n. Table TIME · EVENT · EVENT ID · BROWSER (Sent / — / Failed) · SERVER · DEDUPLICATED (Yes / —) · STATUS (Received / Deduplicated / Error). **Error rows**: danger-tinted row + detail line (Meta error code, retry n of 5, what to do: e.g. "token expired (190) · replace the token in Settings", "rate limit (613) · retries at …"). Pagination "Showing 1–8 of n · events are kept 30 days". Right: Errors · last 24 h (count pill, per-error rows), Last 24 hours (sent, deduplicated %, server only, event match quality), tip "How deduplication works" |
| Meta Pixel + CAPI · Settings `?tab=settings` | `2139:57369` | **Settings** tab active. "Pixel ID and access token": Pixel ID (Copy), Conversions API access token (lock, `••••Xk7P`, **Replace**, write-only helper), Business, Currency (read-only BDT), success banner "Token accepted … last checked". Tracking settings mirror GA4: Send Purchase when (Order is confirmed), Events to send (select "5 of 5 events"; Purchase server only), Advanced matching (SHA-256 hashed phone and email), Wait for cookie consent, Include delivery charge in value. Right: Connection check (Pixel ID found, token accepted, domain verified, event match quality), tips "Tokens are write-only" and "IDs only, no code box" |
| TikTok Pixel + Events API · Connected `/integrations/tiktok` | `2140:58094` | The connected state after the connect flow `2133:53731`. Same layout as GA4: Connected + Ad tracking pills, Open Events Manager / **Send test event**, Disconnect. Tabs Overview · Events · Test events · Settings. Pixel ID (Copy) + Events API access token (masked, Replace), pixel name "found", currency, dedup banner (shared event_id). "Events · last 7 days": ViewContent, AddToCart, InitiateCheckout (browser + server, Active); PlaceAnOrder, CompletePayment (Server only). Tracking settings: Send CompletePayment when, Advanced matching, cookie consent, delivery charge. Right: Connection check (incl. "Pixel diagnostics · 1 warning"), Last 30 days, tip |
| GTM (server) · tagging server URL error | `2140:58941` | Copy of `2133:54292` with the Server container card in edit mode: Tagging server URL input in the error style (danger border, as on TikTok `2133:54284`) with the pasted web-container URL truncated, and the message "This is a web container (gtm.js). Paste your server container's tagging server URL, e.g. https://sgtm.yourshop.com.". Server health shows "Not checked · fix the URL first". Danger banner: "Not saved. Events keep going to {current URL} until a new URL passes every check below." Check rows: Starts with https:// · Not a web container · Your own domain or subdomain · Answers /healthz within 5 s (Not checked). Cancel / **Check and save** (disabled until valid). Other messages: "Use an https:// address." (http) and "We couldn't reach {url}/healthz (timeout after 5 s)." (unreachable) |
| Catalog · Products with issues drawer `/integrations/meta-catalog?issues=1` | `2141:57154` (drawer `2141:57359`) | Opened from "Fix all" / the issue rows on `2134:65506`. Uses the 520 px right-drawer pattern (`2114:10458`, 0.48 overlay). Header: Meta logo, "Products with issues · n", "checked by Meta at {time}…". Chips All · n / Disapproved · n / Limited reach · n; search product or SKU, Issue: All. Item rows: thumbnail, product · variant, impact pill (**Disapproved** danger / **Limited reach** warning), SKU, the issue in plain words, **fix link** that deep-links to the product editor field (Replace photo, Edit price, Edit description, Add brand, Add barcode, Change category). Footer: Close / **Sync now**. The same drawer serves Google Merchant Center `2134:66100` ("Product issues from Google" → issues from Google; title and source change) |
| Product editor · Write with AI (description) `/products/:id` | `2141:59985` (panel `2141:60490`) | Copy of the product editor `60:9381`, cropped to 1400 px. "Write with AI" in the description toolbar opens an inline panel under the editor (tinted box like the Claude `31:5788` "Try it" card): header + "Claude · 1 credit per draft" pill + Close; "What should it mention? (optional)"; chip groups **Tone** Warm / Formal / Playful, **Length** Short / Medium / Long, **Language** বাংলা / English / Both (wraps); draft box (Draft n of n · language · tone · length, "‹ Previous draft", Bangla text in Bangla/16, a line asking the merchant to check the facts before saving); actions **Insert below** / Replace description / Try again + "Used n credits · n left this month". Nothing is saved until the product is saved. When credits are out, the actions are disabled and the panel shows the low-credit banner from `2142:58681` |
| AI credits · usage card | `2142:58592` (card `2142:58593`; low state `2142:58681`) | 760 px card for the Claude / AI photos **Usage** tab: AI credits + "Shared by Claude and AI product photos · resets {date}" + Buy more credits; big number "n of N left this month" + bar; Plan allowance (used first, resets) / Purchased credits (never expire) boxes; "Used this month · n credits" by feature with bars (Orders from chat, Product descriptions, Shopper replies, AI product photos, Ask about your numbers; unit cost per row; failed and undone photo edits are free); "Alert me when 10% is left" toggle (AI tools pause when credits run out; the rest of the shop keeps working). 340 px **running-low** state of `31:6430`: warning bar, danger banner "about n days left", **Buy 1,000 credits · ৳ x** (prices are config) |
| Integrations list · with feeds `/integrations` | `2143:59642` | **Copy** of `14:980` (the built frame was not edited), named "Merchant / Integrations – with feeds". New group **Sales channels** between Messaging and AI for growth: Facebook & Instagram catalog (Connected, "410 of 412 live · synced 8 min ago", Manage) and Google Merchant Center ("G" tile, **Needs attention**, "4 disapproved · fix in the product editor", Manage). Chips All · 31, Connected · 6 |
| Mobile · GA4 detail | `2144:61819` (page 2:5) | Pattern from `2081:1197`: StatusBar, back app bar "Google Analytics 4 / Integrations · Marketing & tracking", compact header (logo, Connected pill, last event), tabs Overview · Events · Test & verify · Settings (scroll sideways). Cards stacked: Connection check, Measurement ID and API secret (fields stacked; secret masked with **Replace**), Last 30 days, Ecommerce events as a list (event, when it fires, browser/server count, status pill), Tracking settings (select row stacked), tip, red Disconnect link; sticky **Send test event**; MobileTabBar |
| Mobile · AI product photos detail | `2144:63514` (page 2:5) | Same pattern: app bar "AI product photos / Integrations · AI for growth", header (AI tile, On pill), tabs Overview · Photo history · Settings. AI credits card first, Try it (before/after side by side 180 px, background chips wrap, full-width Try another background / **Save to product**), Recent photo edits as a list (product · photos, edit + credits, status pill), Photo settings (selects stacked), Photo rules, privacy tip, red "Turn off"; sticky **Try on a photo** |

Gaps / open: Meta Events tab empty state and loading come from `148:34032` (not drawn). No mobile frames for Meta Events or
Settings (they stack below `lg`; event rows become cards like `2081:1561`). The Merchant Center variant of the issues
drawer isn't drawn separately. `30:3011` (page 2:5) was widened to 6680 px for the two mobile frames.

## Phase 9a — Observability (super admin) (page 5:189, section `2154:11570` "Platform · Observability (Phase 9a)")
Roadmap 9.1; un-hides Q106. The originals stay in `49:7265` (Integration health `39:13048`, Incident `43:12377`) and are
**not** edited: the 9a frames are copies cut down to what 9.1 can back with real data. The new section sits right of
`49:7265` (x 4960, y 8874). Same shell, tokens, text styles and components as the originals (PlatformSidebar `15:2`,
Button `3:19`, StatusPill `31:6633`, the dialog pattern from Adjust SMS credits `2095:8345`). **No mobile frames**: the
super-admin app is desktop-only in Figma (as in Q125/Q137); below `lg` cards go 2-up then 1-up and tables scroll inside
their card. States follow `148:34032`.

| Screen / route | Node id | Build notes |
|---|---|---|
| Integration health `/integration-health` | `2149:10653` | Header `2149:10664`: range tabs **Last 24 h / 7 days / 30 days** (uptime + sparkline window), primary **Open incident**. Status banner `2149:10676` (shown only when a component isn't operational): worst state + one-line cause, counts pills operational / degraded / down, **View incident** (when one is linked). Groups, each a row of provider cards: **Platform services** `2149:11379` (rows `2149:11382`, `2149:11457`: API, Storefront, Merchant dashboard, Scheduler, PostgreSQL, Redis, Gotenberg, Object storage) · **Couriers** `2149:10688` (Steadfast, Pathao, RedX) · **Payment gateways** `2149:10814` (bKash, SSLCommerz, Nagad) · **Messaging, feeds & services** `2149:10915` (rows `2149:10918`, `2149:11804`: SMS gateway, Email, Meta CAPI & catalog, Google Merchant feed, Cloudflare for SaaS, Anthropic AI). **Queue workers** `2149:11015`: one row per queue (default, media, notifications, sms, webhooks, webhooks-out, tracking, documents, bulk, campaigns, automations, domains, billing, feeds, ai) with backlog bar, jobs, oldest-job age (amber near, red over 5 min), footer failed jobs 24 h; header pill "n over 5 min". **Alert rules** `2150:10861` (read-only; thresholds live in config): API 5xx rate, API p95 latency, Queue wait, Database CPU, Redis memory, Scheduler heartbeat, Provider health; each OK / Firing · {component}; **Open Sentry** (external link). **Incidents** `2149:11070`: last 7 days, newest first (title, status pill, start · duration, last update text), "Full history →" to the list, stats incidents · 7 days, mean time to resolve, platform uptime · 30 d. Sidebar `2149:10654` shows the status line in its degraded form |
| Provider / service card | e.g. the API card in `2149:11382`; states `2154:11368` | Icon or logo tile, name, subtitle, uptime % for the range, status pill, 24 h sparkline, three metric rows (label + value, chosen per component: p95 latency, error / 5xx rate, plus one of requests/min, last check, last run, connections, memory, merchants connected …), optional note strip for non-operational states (`2154:11368`) |
| Incident detail `/integration-health/incidents/:id` | `2151:11595` | Breadcrumb `2151:11606`. Header `2151:11613`: provider/component tile, title, status pill, severity pill, sub-line "INC-n · component · opened by alert “rule” / by {admin} · {when} · ongoing/duration · Owner"; **Resolve incident** (secondary) + **Post update** (primary); both hidden once resolved. Status stepper `2151:11624` Investigating → Identified → Monitoring → Resolved with who/when per reached step + time to identify. Stat tiles `2151:11660`: affected components (n + names), duration, p95 latency (vs normal), error rate (vs alert threshold). Charts `2151:11689`: error rate and p95 latency, last 6 h, with the incident-start marker and threshold line. Timeline `2151:11917`: entries (avatar/initials, author or "System", role · time, kind pill: status name / Update / Note, body), inline "Add an internal note" + **Post note**. Right column: **Details** `2151:12223` (severity, opened by, owner, started, last update, resolved) + **Edit details**; **Affected components** `2151:12267` (component + current state) |
| Incidents list `/integration-health/incidents` | `2152:11027` | Header + **Open incident**; stat tiles `2152:11091` (ongoing, incidents · 30 days by severity, mean time to resolve, uptime · 30 days); filters `2152:11443` status tabs All / Ongoing / Resolved with counts + severity tabs All / SEV-1 / SEV-2 / SEV-3; table `2152:11460` INCIDENT (title + "INC-n · components") · SEVERITY · STARTED · DURATION · OWNER · STATUS; row opens detail; "Load more" (cursor) |
| Dialog · Open incident | `2153:11184` | Title (required), Severity SEV-1 Major / SEV-2 Partial / SEV-3 Minor (required), Affected components (multi-select from the monitored list, ≥ 1), Starting status Investigating / Identified, First update (required, ≥ 10 chars); summary "When you open it" (next number, owner = you, on-call emailed); footer "Logged as {admin} · saved to the audit log", Cancel / **Open incident**. "Edit details" reuses this dialog without Starting status and First update |
| Dialog · Post update | `2153:11336` | Status options Investigating / Identified / Monitoring / "Keep as {current}" (any open status can be chosen, including moving back to Investigating), Update text (required, ≥ 10 chars); summary (status change, new timeline entry); Cancel / **Post update** |
| Dialog · Resolve incident | `2153:11477` | Impact ended at (datetime, ≥ start, ≤ now), Cause · required: Provider issue / Our code or deploy / Infrastructure / Unknown, Resolution summary (required, ≥ 10 chars; final timeline entry); summary (status → Resolved, duration, still-firing alerts open a new incident); Cancel / **Resolve incident** |
| States board | `2154:11198` | Health loading `2154:11202` (skeleton), health error `2154:11234` ("Couldn’t load health data" + Try again / Open Sentry), no checks yet `2154:11243`, no incidents `2154:11322` (+ Open incident), incident filters no results `2154:11315` (Clear filters), incident action error `2154:11336` (409/stale: "Couldn’t post the update" + Reload); banners `2154:11250` stale data (warning) and success toast; **card states** `2154:11368` Operational / Degraded / Down / No data; **sidebar status line** `2154:11498` "Production · all systems normal" (success dot) / "· n degraded" (warning) / "· n down" (danger) / "· status unknown" (muted); **dashboard card** `2154:11511`: all-normal variant `2154:11512` and the existing degraded card (copy `2154:11541` of `15:490`) |
| Dashboard card (existing) | `15:490` in `15:123` | Build as in `2154:11511`: six rows, non-operational components first (amber/red value + reason, e.g. "97.4% · slow"), then platform services and provider groups; "Last 24 h"; whole card links to `/integration-health` |
| Sidebar status line (existing) | inside PlatformSidebar `15:2` (`I15:124;15:9`) | Live from the health summary: worst state wins; links to `/integration-health`. The Integration health nav badge = open incidents count |

**Fields per screen (for the 9a contract).**
- *Component* (one per monitored thing): `key`, `name`, `group` (platform | couriers | payments | messaging), `subtitle`,
  `status` (operational | degraded | down | unknown), `uptime_percent` for the range, `sparkline` (24 points),
  `metrics` (2–3 of `{label, value, unit, tone?}`), `status_reason` (short, when not operational), `last_checked_at`,
  `open_incident_id?`, `merchants_connected?` (providers only, platform-wide count).
- *Health summary* (sidebar, banner, dashboard card): `overall_status`, counts per status, `worst` component(s) with
  reason, `open_incidents_count`, `checked_at`, `stale` flag when the latest checks are older than ~2 min.
- *Queue*: `name`, `description`, `jobs`, `oldest_job_age_seconds`, `state` (ok | warn | over_threshold); plus
  `failed_jobs_24h`, `threshold_seconds` (300).
- *Alert rule* (read-only): `key`, `name`, `condition` (human text), `state` (ok | firing), `firing_components[]`.
- *Incident*: `id`, `number` (INC-n), `title`, `severity` (sev1 | sev2 | sev3), `status` (investigating | identified |
  monitoring | resolved), `source` (alert + rule key | manual), `components[]`, `owner`, `opened_by`, `started_at`,
  `identified_at?`, `monitoring_at?`, `resolved_at?`, `impact_ended_at?`, `cause?` (provider | deploy | infrastructure |
  unknown), `duration_seconds`, `last_update`, metrics snapshot for the tiles/charts (error rate and p95 series, normal
  value, threshold).
- *Incident update*: `id`, `kind` (status_change | update | note), `status?`, `body`, `author` (admin or System), `created_at`.
- *Actions*: open incident, edit details (title, severity, components, owner), post update (status + text), add note,
  resolve (impact ended at, cause, summary). Every action writes `audit_logs`. Lists: incidents filter by status and
  severity, cursor pagination; health range 24h | 7d | 30d.

**Hidden in 9a (present in `39:13048` / `43:12377`, not built):** Public status page button and any merchant-facing
status (out of scope); **Notify affected merchants** card and button, and the incident **Merchant status message**
composer with bn/en text, channels, SMS cost and "auto-post resolved message" (merchant communication, needs its own
decision); **Affected merchants** table and "Merchants affected / Bookings delayed" tiles (no per-shop impact
attribution; courier auto-fallback / rebook doesn't exist); **Retry queue** card actions Replay n bookings, Pause
retries, Reroute to Steadfast, and **Replay DLQ** (operational actions on tenant jobs, not observability); **Escalate to
Pathao** and "Pathao status page" (no provider escalation integration); Paperfly, CarryBee and aamarPay cards (not
integrated); SMS **delivery rate by operator** and Meta **events · last 24 h** breakdowns (they live on the SMS log and
Meta Events tabs, not health); the **Maintenance** incident type / scheduled maintenance (later); "tokenized auto-pay"
in the payments subtitle.

## Phase 9b — Backups (super admin) (page 5:189, section `2157:11252` "Platform · Backups (Phase 9b)")
Roadmap 9.2. New section right of the 9a section `2154:11570` (x 13640, y 8874). Every frame is a copy of a 9a frame
(the 9a and older frames are **not** edited): same shell, tokens, text styles and components (PlatformSidebar `15:2`,
Button `3:19`, StatusPill `31:6633`, provider/service card + states from `2154:11368`, stat tiles and table from
Incidents list `2152:11027`, states board from `2154:11198`, drawer from Sender ID review drawer `2095:8922`).
**Read-only everywhere:** restores and drills are never started from the web, only from the runbook
(`docs/deployment/BACKUP-RESTORE.md`, `infrastructure/backup/restore-drill.sh`). **No mobile frames** (desktop-only
super admin, as in 9a); below `lg` stat tiles go 2-up then 1-up, the policy columns stack, tables scroll inside their card.
States follow `148:34032`. All times Asia/Dhaka.

| Screen / route | Node id | Build notes |
|---|---|---|
| Integration health — Backups card `/integration-health` | `2157:11253` (card `2157:12177` in row `2157:12176`) | Copy of `2149:10653` with a third Platform services row holding the **Backups** card (group subtitle `2157:11287` now "9 services · app, data, storage and backups"). Card = provider card pattern: icon tile (icon/package), "Backups" / "Base backups · WAL · PITR", big value **PITR window** (e.g. "14 d") in place of uptime, status pill, sparkline, three metric rows **Last base backup** (age), **WAL archive lag**, **Last restore drill** (age · passed/failed), "View backups →" link row; the whole card links to `/integration-health/backups`. Feeds the sidebar status line and dashboard card like any other component |
| Backups card states | `2157:12447`: Operational `2157:12448` · Degraded `2157:12473` · Down `2157:12500` · No data `2157:12527` | Degraded: amber value(s) + note strip, e.g. "Last backup 31 h ago · Restore drill overdue (41 days)". Down: red value + note "WAL archiving failing · 37 failures in 24 h" (PITR window shrinks). No data: "—" values, neutral pill, note "No backup report yet" |
| Backups `/integration-health/backups` | `2158:11503` | Breadcrumb `2158:11514` Integration health › Backups. Header `2158:11519`: title + status pill (Operational / Degraded / Down / No data), sub-line, secondary **Read the runbook** (opens the runbook doc; no other actions). Stat tiles `2158:11525` + `2158:11840` (3 + 3): **Recoverable window** (14 d, earliest → latest recoverable point), **Last full backup** (age; started · duration · size), **Last differential** (same), **WAL archive** (last archived age; lag · failures 24 h), **Repository size** (total; full / differential counts · WAL size · encrypted), **Last restore drill** (duration; date · vs 1 h target · Passed n/n or Failed). Read-only notice `2158:11884` "Restores never start from here" + runbook path. **Backup policy** panel `2158:11887` (read-only from config) in three columns: Schedule (full weekly Sun 02:00, differential daily 02:00 not Sunday, continuous WAL · archive_timeout 60 s — the page renders the configured value, 30 s since Q415, Asia/Dhaka) · Retention & storage (14 days, encryption on, repository "s3 · storeplix-backups-prod · ap-southeast-1", credentials never shown) · Targets (RPO ≤ 5 min, RTO < 1 h, restore drill monthly · overdue after 35 days, report every 15 min). **Backup runs** header `2158:12145` + table `2158:11571`: KIND (Full / Differential / Expire / Archive check + backup label or description) · STARTED · DURATION · SIZE ("—" when none) · STATUS (Succeeded, or Failed pill + short error); "Showing n of N" + **Load more** (cursor). **Restore drills** header `2158:12148` + table `2158:12014`: STARTED (+ "DRILL-n · host") · TARGET TIME · DURATION (amber when ≥ 1 h) · CHECKS (passed/total) · RUN BY · RESULT (Passed / Failed); row opens the drill drawer; Load more |
| Drawer · Restore drill (passed) | frame `2159:12259`, drawer `2159:12583` | 520 px right drawer over the Backups page. Header `2159:12584`: "Restore drill · {date}" + Passed/Failed pill, "DRILL-n · run by {name} · scratch host {host}", close. Sections: **Drill** `2159:12594` (target time, restored-from backup label, started, finished, run by, host); **Durations** `2159:12661` (restore, WAL replay, verification, total vs 1 h target — green under, amber at/over); **Checks** `2159:12614` "n/n passed", one row per check with pass ✓ / fail ⚠ (migrations current, RLS enabled on all RLS tables, DB roles present, row counts sane, latest order ≤ target time, tenant reads go through RLS, FKs valid, sequences ahead of max ids, extensions present, media references resolve, API boots, finished under 1 h); **Notes** `2159:12720` (free text from the report); report box `2159:12637` "Report from infrastructure/backup/restore-drill.sh" + received time. Footer `2159:12651`: "Drill report · DRILL-n" + **Close** (no actions) |
| Drawer · Restore drill (failed check) | `2159:12908` | Same drawer: Failed pill, "11/12 passed · 1 failed", failed row in danger colour with the reason ("Row counts sane · orders 12% below source at target time"), notes explain |
| States board | `2157:12365` | Page loading `2157:12369` (skeleton); load error `2157:12401` ("Couldn’t load backup status" + Try again); no backups reported yet `2157:12410` (BACKUP_REPORT_TOKEN / backup profile not set up + **Read the runbook**); no drills yet `2157:12418` ("Run the first drill — docs/deployment/BACKUP-RESTORE.md" + Read the runbook); stale data banner `2157:12441` ("Backup status is stale — the last report arrived 3 h ago…"); Backups card states `2157:12447` |

**Fields per screen (for the 9b contract).**
- *Backup summary* (card + page header + tiles): `status` (operational | degraded | down | unknown), `status_reasons[]`
  (short, e.g. "Last backup 31 h ago", "WAL archiving failing", "Restore drill overdue (41 days)"),
  `recovery_window` {`earliest_at`, `latest_at`, `days`}, `last_full` and `last_differential` {`label`, `started_at`,
  `finished_at`, `duration_seconds`, `size_bytes`}, `wal` {`last_archived_at`, `lag_seconds`, `failures_24h`,
  `last_failure_message?`}, `repository` {`size_bytes`, `full_count`, `differential_count`, `wal_size_bytes`,
  `encrypted`}, `last_drill` {`id`, `started_at`, `duration_seconds`, `result`, `checks_passed`, `checks_total`},
  `drill_overdue_days?`, `reported_at` (last report from the backup host), `stale` flag (report older than the expected
  interval), `configured` (false → "No backups reported yet").
- *Policy* (read-only, from config): `schedule` {`full` (weekday + time), `differential` (time), `wal_archive_timeout_seconds`},
  `timezone`, `retention_days`, `encryption` (bool), `repository` {`type`, `bucket`, `region`} (no credentials ever),
  `targets` {`rpo_seconds` 300, `rto_seconds` 3600}, `drill_interval_days`, `drill_overdue_after_days`,
  `report_interval_minutes`.
- *Backup run*: `id`, `kind` (full | differential | expire | archive_check), `label?` (backup label) or description,
  `started_at`, `finished_at?`, `duration_seconds`, `size_bytes?` (negative/freed for expire), `status` (succeeded |
  failed | running?), `error?` (short, redacted). List newest first, cursor pagination.
- *Restore drill*: `id`, `number` (DRILL-n), `started_at`, `finished_at`, `target_time`, `restored_from_label`,
  `host`, `run_by` (name text from the report), `durations` {`restore_seconds`, `wal_replay_seconds`,
  `verify_seconds`, `total_seconds`}, `target_seconds` (3600), `result` (passed | failed), `checks[]` {`key`, `label`,
  `passed`, `detail?`}, `checks_passed`, `checks_total`, `notes?`, `report_source` ("infrastructure/backup/restore-drill.sh"),
  `received_at`. List newest first, cursor pagination; detail for the drawer.
- *Actions*: none in the UI (read-only). Writes only come from the backup host / drill script with
  `BACKUP_REPORT_TOKEN`. Feeds the Backups component in health (status, metrics, note) and the alert evaluator.

## Phase 9d — Security hardening (super admin) (page 5:189, section `2167:11865` "Platform · Security (Phase 9d)")
Roadmap 9.4 + Q100 (hash-chained audit log, Verify chain, before/after diff). New section right of the 9b section
`2157:11252` (x 20760, y 8874). Desktop frames are copies of existing frames (originals **not** edited): the Security
page is cut from Backups `2158:11503`, the drawer from the restore-drill drawer `2159:12908` with fields from Open incident
`2153:11184`, the states board from `2157:12365`, the audit log variants from `39:16118`. Same shell, tokens, text styles
and components (PlatformSidebar `15:2` with **Platform settings** active, Button `3:19`, StatusPill `31:6633`, Pill).
**Audit log `39:16118` already shows** Verify chain, the "Kept 2 years, tamper-evident" banner with "Chain intact", and an
expanded row with Before / After diff, Event/Request ID, session, user agent and "Entry hash ← prev" — build it as drawn
(un-hides the Q100 parts); the 9d frames add only the missing states. **Mobile:** two 390 px frames were added on request
(the super admin was desktop-only so far, Q125/Q137); other screens follow the 9a rule (cards 2-up then 1-up, tables
scroll inside their card). Merchant side: nothing — merchant frames have no audit diff or chain (Staff "Activity &
security" `89:26779` is a different feature). States follow `148:34032`. All times Asia/Dhaka.

| Screen / route | Node id | Build notes |
|---|---|---|
| Security hardening `/security` (proposed; reached from Platform settings › Security) | `2167:11866` | Breadcrumb Platform settings / Security hardening. Header `2167:11882`: title + pill (`n high open` warning, or "No high findings" success), sub-line, secondary **Read the security runbook** (only action). Stat tiles `2167:11889` + `2167:11911`: **Open high & critical** (n; pentest · dependency split; red when > 0), **Dependency audit** (age of last run; critical/high/moderate/low counts), **CSP reports · 24 h** (count; directives · apps · % extension noise), **Pentest · {month}** (fixed / total; open by severity, retest date), **Audit chain** (Intact green / Broken red / Not verified; last verified · entry count · schedule), **CSP mode** (Enforced / Report-only per app). Notice `2167:11933` "Fix findings in code, not here". **Dependency audit** panel `2167:11936` (read-only) in three columns: API · composer, JS workspace · pnpm (last run + duration, packages, advisories by severity, Passed/Failed), Policy (CI fails on high + critical, ignored count + expiry, ignore rule needs reason + expiry ≤ 90 days, report sent by CI). **Open dependency advisories** `2167:11983` + table `2167:11986`: PACKAGE (+ app · dev only) · ADVISORY · INSTALLED · FIXED IN · SEVERITY pill + status text (Open · n days / PR / Ignored until …); moderate and above, Load more. **CSP violation reports · last 24 h** `2169:13001` + table `2169:13004`: DIRECTIVE · APP · REPORTS · PAGES · LAST SEEN · TOP BLOCKED ORIGINS (class pill Extensions / Content / Review / Investigate + "origin n · origin n"). **Pentest findings** `2167:12103` + table `2167:12106`: FINDING (title + "PT-n · area") · OWNER · SEVERITY (coloured text) · DUE · RETEST (Pending / — / Passed date) · STATUS pill (Open info, Fixing warning, Fixed success, Accepted risk neutral); open first; row opens the drawer |
| Drawer · Pentest finding | `2167:12189` | 520 px right drawer over the Security page. Header: "PT-n · title" + severity pill, "Pentest {month} · report § · found {date}", close. **Finding** (read-only from the report): Area, Severity (+ CVSS), Found, Linked fix, Retest, Reference (vendor PDF stays private, never uploaded). **Update** form `2169:13307`: Status `2169:13275` radio cards Open / Fixing / Fixed / Accepted risk; Owner select `2169:13289` (platform team); Due date `2169:13295` (defaults by severity: High 30 d, Medium 60, Low 90); Note · required `2169:13301` (≥ 10 chars). **History** (status/owner/due changes, who, when). **Description**. Info box "Status rules": Fixed needs a passed retest (date + who), Accepted risk needs reason + expiry; severity/description not editable. Footer "Logged as {admin}" + Cancel / **Save changes**; writes `audit_logs` |
| Audit log — Verifying chain | `2167:12454` | Copy of `39:16118`: banner `2167:12471` "Verifying the chain…" + progress bar `2169:13324` + "n of N entries · about x min left · you can leave this page", pill info "Verifying n%"; Verify chain button `2167:12469` disabled "Verifying…". Verification runs as a queued job; the page polls |
| Audit log — Chain broken | `2167:12663` | Banner `2167:12680` in danger: "Chain broken at entry #n" + which entry (time · action) + "later entries can't be proven untouched · super admins emailed · runbook" + checked at / entry count, pill "Chain broken", **Show entry** `2169:13327` (scrolls to and expands that row). Broken row `2167:12863` tinted danger. Expanded row shows the existing diff + hashes |
| States board | `2167:12284` | Security page loading `2167:12288`; load error `2167:12320` (Try again); no dependency audit yet `2167:12328` (CI job / report token + runbook); no pentest findings `2167:12336`; no CSP reports in 24 h `2169:13329`; no open advisories `2169:13341`. Banners `2167:12343`: dependency audit stale `2167:12344`; finding save conflict 409 `2169:13353` (Reload); **audit chain banner states** never verified `2169:13359`, verifying `2169:13365`, intact `2169:13371`, broken `2169:13377`, check failed / timed out `2169:13383` |
| Security · mobile 390 | `2170:13004` | Stat tiles 2-up, notice, Dependency audit as key/value list, advisories / CSP / pentest as stacked list items (title + pill + meta + note), Load more. Tap a finding → drawer as a full-screen sheet |
| Audit log · chain broken + entry · mobile 390 | `2170:13131` | Verify chain / Filters · n / Export CSV, broken banner + Show entry, expanded entry card (pill "Hash mismatch", reason, IP, event ID, stored vs recomputed vs previous hash, Before and After stacked with removed/added line tints, Copy JSON / Collapse), entry cards, Previous / Next |

**Fields per screen (for the 9d contract).**
- *Security summary*: `open_high_count` {`pentest`, `dependency`}, `dependency_audit` {`last_run_at`, `stale`, `counts` by
  severity, `ecosystems[]` {`key` (composer | pnpm), `packages`, `counts`, `result`, `duration_seconds`}, `ignored_count`,
  `next_ignore_expiry`}, `csp` {`reports_24h`, `directives`, `apps`, `extension_share`, `mode_per_app`}, `pentest`
  {`label`, `fixed`, `total`, `open_by_severity`, `retest_on?`}, `audit_chain` (see below).
- *Advisory*: `id`, `package`, `ecosystem`, `apps[]`, `dev_only`, `advisory_id`, `title`, `severity` (critical | high |
  moderate | low), `installed_version`, `fixed_version?`, `first_seen_at`, `status` (open | ignored), `ignored_until?`,
  `ignore_reason?`, `linked_pr?`. Cursor pagination.
- *CSP group* (24 h): `directive`, `app` (api | merchant | admin | storefront), `reports`, `pages`, `last_seen_at`,
  `classification` (extension | content | review | investigate), `top_blocked_origins[]` {`origin`, `count`}. Stored per
  report: directive, blocked origin, page path, app, time — no cookies, IP or body.
- *Pentest finding*: `id`, `ref` (PT-n), `title`, `area`, `severity`, `cvss?`, `found_at`, `report_ref`, `description`,
  `owner`, `due_on`, `status` (open | fixing | fixed | accepted_risk), `retest` {`status` (pending | passed | failed),
  `at?`, `by?`}, `linked_fix?`, `accepted_until?`, `history[]` {`kind`, `from?`, `to?`, `note`, `actor`, `at`}.
  *Action*: update status / owner / due with a required note (Fixed needs retest passed; Accepted risk needs reason +
  expiry); writes `audit_logs`; 409 on stale version.
- *Audit chain*: `status` (never_verified | verifying | intact | broken | failed), `last_verified_at`, `entries_checked`,
  `entries_total`, `progress_percent?`, `broken_at?` {`entry_id`, `sequence`, `occurred_at`, `action`}, `failure_reason?`,
  `next_scheduled_at`. *Action*: Verify chain (queued, one at a time, writes `audit_logs`). *Entry*: `sequence`,
  `hash`, `prev_hash`, `hash_valid` (for the broken row), `before` / `after` JSON (secrets redacted) for the diff.
