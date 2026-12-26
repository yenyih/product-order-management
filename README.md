# eSIM product and order management

We sell travel eSIMs on our website, Shopee MY and Lazada MY, and buy each one from a provider when a buyer has paid. This system:

- groups the provider's 570 products into listings that fit each channel, with a price per channel;
- takes in orders from all three channels and buys exactly one eSIM for each unit;
- delivers the QR code through a page that can be closed again;
- handles refunds per eSIM, and shows what every order really earned.

There is an API, a worker, a back office for staff, and mocks of the provider, both marketplaces and the mail service. No real account is needed.

**Contents:** [Start](#start) · [Problems and solutions](#problems-and-solutions) · [Listing grouping](#listing-grouping) · [Database](#database) · [Orders and events](#orders-and-events) · [Refunds and profit](#refunds-and-profit) · [Technology](#technology) · [Tests and load](#tests-and-load) · [Assumptions](#assumptions) · [Limits](#limits) · [Next steps](#next-steps)

## Start

You need Docker with Compose. Nothing else has to be installed or configured.

```bash
docker compose up --build --wait
docker compose run --rm demo
```

The first command builds the images, runs the migrations and the seed, and returns once everything is healthy. The second walks through orders, repeats, failures, refunds, profit and prices, prints what it checks, and exits 1 on a wrong result. At the end it counts purchases and messages once more, after all repeats were handled. It can run again and again. With Node and pnpm, `pnpm demo` does the same.

Then open the back office at <http://localhost:3001>:

| Login | Password | May |
|---|---|---|
| `admin@example.com` | `local-only-admin` | everything |
| `operations@example.com` | `local-only-operations` | listings, prices, orders, buying again; no profit |
| `finance@example.com` | `local-only-finance` | profit, reports, provider credits; no changes to orders or prices |

The seed adds the catalogue, 57 live listings, these users and 12 past orders: on each channel one without a refund, and one for each of the three refund cases.

**Settings.** Every variable has a default for local use. To change one, copy `.env.example`, which explains them all, to `.env`. If a port is taken, change only that port there: `API_HOST_PORT`, `WEB_HOST_PORT`, `MOCKS_HOST_PORT`, `POSTGRES_HOST_PORT` or `VALKEY_HOST_PORT`. All addresses follow from them, also outside Docker.

**Services.** `migrate` runs the migrations and the seed, then ends; running it again changes nothing. `api`, `worker`, `web` and `mocks` stay up, beside `postgres` and `valkey`. All ports are on 127.0.0.1 only. The API's own port (3000) is there for the website's endpoint, the webhooks and the demo; browsers go through the web app.

**Stop:** `docker compose down`, or `docker compose down --volumes` to delete the data too.

**Update:** stop what uses the database first, so that no old version runs during a migration:

```bash
docker compose stop api worker
docker compose up --build --wait
```

**To work on the code** you need Node 24.22.3 or a later 24, and pnpm 8.15.5 (`corepack enable`):

```bash
cp .env.example .env
pnpm install
docker compose up --wait postgres valkey
pnpm db:migrate
pnpm db:seed
pnpm dev
```

This runs the same system outside Docker, on the same ports, so stop the Compose services first. The API is then described at <http://localhost:3000/docs>, which a production build doesn't have.

## Problems and solutions

| Request | The problem behind it | What we do |
|---|---|---|
| Group 570 products | Shoppers can't use a flat list, and marketplaces refuse listings that are too large or too wide in price | Rules kept as data, one check of the limits for every change, and nothing dropped |
| Price per channel | Fees differ per channel, but nobody can type 1,710 prices | A default by formula, and an override per channel and product. A change is pushed to the marketplace |
| Take in orders | A repeat that buys twice loses money, a lost one leaves an angry buyer | Unique keys in the database, one idempotency key per purchase, and sweeps that find unfinished work |
| Refunds | What the buyer gets and what the provider credits differ, and the gap is our loss | Two separate amounts per eSIM; the QR code is hidden at the request |
| Profit per order | Price minus cost is wrong once there are fees and refunds | An estimate first, then the marketplace's own figure, always marked as one or the other |
| Reporting | The best seller may be the biggest loss | Profit by day, channel and country, after refunds |

## Listing grouping

The catalogue is ten full grids: five destinations, each with day passes and data plans. Every variation is one provider product. The tiers are *Data* and *Days*.

| | Shopee | Lazada | Website |
|---|---|---|---|
| Listings | 35 | 12 | 10 |
| Products covered | 570 of 570 | 570 of 570 | 570 of 570 |
| Most variations in one listing (limit) | 48 (50) | 60 (60) | 120 (none) |
| Widest price range (limit) | 6.59× (7×) | 79.78× (none) | 79.78× (none) |

**Shopee.** The price range decides here: each of the ten groups spans 19.9× to 79.8×, so each has to be split.

- **By data size first.** 1/2/3GB per day, unlimited, small plans (1–5GB) and large plans (10–50GB) are listings of their own. A shopper picks an amount of data and then compares days. The titles say clearly what is inside.
- **Then by days.** Day passes of 1/2/3GB are split into short, medium and long trips. Four destinations share the same ranges, 1–3, 4–12 and 15–30 days.
- **Hong Kong & Macau has ranges of its own** (1–4, 5–14, 15–30), because it is sold for every number of days from 1 to 30. Its largest pass is 100GB a day. We call it that, and not "Unlimited".
- **6.59× leaves some room** for changed prices.
- **The price for this:** to compare 3GB a day with unlimited, a shopper opens two listings. The descriptions don't point to each other yet.
- **Not chosen:** splitting by length of trip with all data sizes together. It mixes cheap 1GB and expensive unlimited passes, which uses up the 7× and makes the ranges uneven.

**Lazada.** Only the number of variations matters, so there is one listing per destination and type. Hong Kong & Macau has 120 day passes, which need at least two listings. We made three, as two would have to put 3GB and 100GB in one. The four listings with 60 are full: a new product there needs a split.

**Website.** No limits, so one listing per destination and type: pick the data, then the days.

**Nothing is dropped.** The split makes every product legal, so leaving one out would only lose sales. One oddity is kept: the plan China 1GB costs us more for 5 days (USD 1.46) than for 7 (USD 1.40).

The rules are in [`presets.ts`](packages/domain/src/presets.ts), the limits in [`limits.ts`](packages/domain/src/limits.ts). The same check runs for the seed, the listing builder, price changes and the daily read of the catalogue. New provider products appear as unlisted, and staff place them. `pnpm listings:print` prints the tables below, and fails if a product is missing or a limit is broken; it needs `pnpm install` first.

Prices are cost × 1.5 at 1 USD = MYR 4.00.

### Shopee: 35 listings

| Listing | Data | Days | Variations | Price range (MYR) | Ratio |
|---|---|---|---|---|---|
| China Daily 1GB/2GB/3GB, 1–3 Days | 1GB, 2GB, 3GB | 1, 2, 3 | 9 | 6.60 – 29.64 | 4.49× |
| China Daily 1GB/2GB/3GB, 4–12 Days | 1GB, 2GB, 3GB | 4, 5, 6, 7, 8, 9, 10, 12 | 24 | 17.28 – 113.88 | 6.59× |
| China Daily 1GB/2GB/3GB, 15–30 Days | 1GB, 2GB, 3GB | 15, 20, 25, 30 | 12 | 58.20 – 276.00 | 4.74× |
| China Unlimited Data, 1–7 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7 | 7 | 20.52 – 122.88 | 5.99× |
| China Unlimited Data, 8–30 Days | Unlimited | 8, 9, 10, 12, 15, 20, 25, 30 | 8 | 140.40 – 526.56 | 3.75× |
| China Data Plan 1–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 7.32 – 31.44 | 4.30× |
| China Data Plan 10–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 43.92 – 230.40 | 5.25× |
| Hong Kong & Macau Daily 1GB/2GB/3GB, 1–4 Days | 1GB, 2GB, 3GB | 1, 2, 3, 4 | 12 | 6.72 – 32.04 | 4.77× |
| Hong Kong & Macau Daily 1GB/2GB/3GB, 5–14 Days | 1GB, 2GB, 3GB | 5, 6, 7, 8, 9, 10, 11, 12, 13, 14 | 30 | 17.64 – 108.60 | 6.16× |
| Hong Kong & Macau Daily 1GB/2GB/3GB, 15–30 Days | 1GB, 2GB, 3GB | 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 48 | 46.56 – 225.00 | 4.83× |
| Hong Kong & Macau Daily 100GB, 1–7 Days | 100GB | 1, 2, 3, 4, 5, 6, 7 | 7 | 16.08 – 89.76 | 5.58× |
| Hong Kong & Macau Daily 100GB, 8–30 Days | 100GB | 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 23 | 102.60 – 372.36 | 3.63× |
| Hong Kong & Macau Data Plan 1–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 5.16 – 26.88 | 5.21× |
| Hong Kong & Macau Data Plan 10–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 30.00 – 165.48 | 5.52× |
| Singapore Daily 1GB/2GB/3GB, 1–3 Days | 1GB, 2GB, 3GB | 1, 2, 3 | 9 | 4.68 – 25.08 | 5.36× |
| Singapore Daily 1GB/2GB/3GB, 4–12 Days | 1GB, 2GB, 3GB | 4, 5, 6, 7, 8, 9, 10, 12 | 24 | 15.36 – 97.32 | 6.34× |
| Singapore Daily 1GB/2GB/3GB, 15–30 Days | 1GB, 2GB, 3GB | 15, 20, 25, 30 | 12 | 50.16 – 235.80 | 4.70× |
| Singapore Unlimited Data, 1–7 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7 | 7 | 16.20 – 86.04 | 5.31× |
| Singapore Unlimited Data, 8–30 Days | Unlimited | 8, 9, 10, 12, 15, 20, 25, 30 | 8 | 98.28 – 368.52 | 3.75× |
| Singapore Data Plan 1–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 8.88 – 27.00 | 3.04× |
| Singapore Data Plan 10–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 30.96 – 176.88 | 5.71× |
| Thailand Daily 1GB/2GB/3GB, 1–3 Days | 1GB, 2GB, 3GB | 1, 2, 3 | 9 | 4.68 – 25.08 | 5.36× |
| Thailand Daily 1GB/2GB/3GB, 4–12 Days | 1GB, 2GB, 3GB | 4, 5, 6, 7, 8, 9, 10, 12 | 24 | 15.36 – 97.32 | 6.34× |
| Thailand Daily 1GB/2GB/3GB, 15–30 Days | 1GB, 2GB, 3GB | 15, 20, 25, 30 | 12 | 50.16 – 235.80 | 4.70× |
| Thailand Unlimited Data, 1–7 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7 | 7 | 16.20 – 86.04 | 5.31× |
| Thailand Unlimited Data, 8–30 Days | Unlimited | 8, 9, 10, 12, 15, 20, 25, 30 | 8 | 98.28 – 368.52 | 3.75× |
| Thailand Data Plan 1–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 8.88 – 27.00 | 3.04× |
| Thailand Data Plan 10–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 30.96 – 176.88 | 5.71× |
| Vietnam Daily 1GB/2GB/3GB, 1–3 Days | 1GB, 2GB, 3GB | 1, 2, 3 | 9 | 7.20 – 34.08 | 4.73× |
| Vietnam Daily 1GB/2GB/3GB, 4–12 Days | 1GB, 2GB, 3GB | 4, 5, 6, 7, 8, 9, 10, 12 | 24 | 19.68 – 122.76 | 6.24× |
| Vietnam Daily 1GB/2GB/3GB, 15–30 Days | 1GB, 2GB, 3GB | 15, 20, 25, 30 | 12 | 64.80 – 306.96 | 4.74× |
| Vietnam Unlimited Data, 1–7 Days | Unlimited | 1, 2, 3, 4, 5, 6, 7 | 7 | 26.52 – 119.40 | 4.50× |
| Vietnam Unlimited Data, 8–30 Days | Unlimited | 8, 9, 10, 12, 15, 20, 25, 30 | 8 | 136.44 – 482.04 | 3.53× |
| Vietnam Data Plan 1–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 7.56 – 37.92 | 5.02× |
| Vietnam Data Plan 10–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 43.92 – 246.36 | 5.61× |

### Lazada: 12 listings

| Listing | Data | Days | Variations | Price range (MYR) | Ratio |
|---|---|---|---|---|---|
| China Daily eSIM, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 6.60 – 526.56 | 79.78× |
| China Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.32 – 230.40 | 31.48× |
| Hong Kong & Macau Daily 1GB/2GB/3GB, 1–14 Days | 1GB, 2GB, 3GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14 | 42 | 6.72 – 108.60 | 16.16× |
| Hong Kong & Macau Daily 1GB/2GB/3GB, 15–30 Days | 1GB, 2GB, 3GB | 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 48 | 46.56 – 225.00 | 4.83× |
| Hong Kong & Macau Daily 100GB, 1–30 Days | 100GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 30 | 16.08 – 372.36 | 23.16× |
| Hong Kong & Macau Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 5.16 – 165.48 | 32.07× |
| Singapore Daily eSIM, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 | 78.74× |
| Singapore Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 | 19.92× |
| Thailand Daily eSIM, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 | 78.74× |
| Thailand Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 | 19.92× |
| Vietnam Daily eSIM, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 7.20 – 482.04 | 66.95× |
| Vietnam Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.56 – 246.36 | 32.59× |

<details>
<summary>Website: 10 listings</summary>

| Listing | Data | Days | Variations | Price range (MYR) | Ratio |
|---|---|---|---|---|---|
| China Daily eSIM, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 6.60 – 526.56 | 79.78× |
| China Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.32 – 230.40 | 31.48× |
| Hong Kong & Macau Daily eSIM, 1–30 Days | 1GB, 2GB, 3GB, 100GB | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 120 | 6.72 – 372.36 | 55.41× |
| Hong Kong & Macau Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 5.16 – 165.48 | 32.07× |
| Singapore Daily eSIM, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 | 78.74× |
| Singapore Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 | 19.92× |
| Thailand Daily eSIM, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 | 78.74× |
| Thailand Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 | 19.92× |
| Vietnam Daily eSIM, 1–30 Days | 1GB, 2GB, 3GB, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 7.20 – 482.04 | 66.95× |
| Vietnam Data Plan 1–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.56 – 246.36 | 32.59× |

</details>

## Database

PostgreSQL, through Prisma. The full schema with comments is in [`schema.prisma`](apps/api/prisma/schema.prisma). This is its centre:

```mermaid
erDiagram
  Destination ||--o{ ProviderProduct : "sold for"
  Destination ||--o{ Listing : "sold for"
  Listing ||--o{ ListingOption : "tier 1 and 2"
  Listing ||--o{ ListingVariation : has
  ProviderProduct ||--o{ ListingVariation : "one product each"
  ProviderProduct ||--o{ ChannelPrice : "override per channel"
  ListingVariation |o--o{ OrderItem : "ordered as"
  Order ||--|{ OrderItem : has
  OrderItem ||--o{ EsimUnit : "one per eSIM"
  EsimUnit ||--o{ EsimPurchase : "attempts to buy"
  EsimUnit ||--o{ DeliveryAttempt : "messages sent"
  Order ||--o{ Refund : has
  Refund ||--|{ RefundLine : has
  EsimUnit |o--o{ RefundLine : "refunded by"
  Order ||--o| OrderSettlement : "how far we know"
  Order ||--o{ SettlementEntry : "what the channel pays"
  OrderItem ||--o| OrderItemFinance : "profit"

  Order {
    enum channel
    string externalOrderId "unique with channel"
    decimal usdMyrRate "copied"
  }
  EsimUnit {
    int unitIndex "unique in its item"
    enum status
    bool deliveryHold
  }
  EsimPurchase {
    string idempotencyKey "unique"
    enum status "one live per unit"
    decimal costUsd "copied"
    string qrCode
  }
  RefundLine {
    decimal buyerRefundMyr
    decimal providerCreditUsd "null until recorded"
  }
  OrderItemFinance {
    decimal profitMyr
    enum state "ESTIMATED or FINAL"
  }
```

Not in the picture: users, sessions, audit log, settings, webhooks as received (`InboundEvent`), events to send (`OutboxEvent`), and orders still to be fetched (`MarketplaceFetch`).

Why it has this shape:

- **The unit is the centre.** An item with quantity 3 has three units. Buying, delivering and refunding happen per unit, so refunding one can't touch the other two.
- **A purchase is not the unit.** A confirmed failure needs a new idempotency key, and the failed attempt stays on record. One partial unique index allows only one live purchase per unit, however many workers run.
- **The database refuses contradictions.** The same order can't be stored twice. A product can't be in two active listings of a channel. A refund line can only name a unit of its own order. Profit must equal earned − cost + credit.
- **"Not recorded" is not 0.** A provider credit is null until someone enters it.
- **Copies on the order.** Price, title, cost and rate are copied, so later changes don't rewrite history.
- **An override belongs to channel and product,** not to a listing, so it survives a new grouping.
- **Profit is stored per item,** because an order can cover several countries. It can be worked out again at any time. Reports read only that table.
- **Limits are rows,** because platforms change them.
- **Money is decimal,** in the database and in code, and is rounded once, at the final MYR amount.

## Orders and events

```mermaid
flowchart LR
  W[Website] -->|POST /v1/orders| A[API]
  M[Shopee and Lazada] -->|push| A
  P[Provider] -->|webhook| A
  B[Back office] --> A
  A -->|change and event in one transaction| D[(PostgreSQL)]
  D -->|relay| Q[(BullMQ on Valkey)]
  Q --> K[Worker]
  K -->|read and write| D
  K -->|buy, look up| P
  K -->|poll, fetch, prices| M
  K -->|link to the order page| E[Mail or marketplace chat]
```

**An event is saved together with its change** (an outbox table), so neither can exist without the other. A relay sends it to a queue. Jobs hold only an id and read the present state, so a repeated or late job does no harm. If Valkey loses everything, sweeps find the unfinished work in PostgreSQL.

| Queue | Work |
|---|---|
| `orders` | handle webhooks |
| `fetches` | fetch marketplace orders and refunds. On its own, so that a slow marketplace can't hold up the provider's webhooks |
| `purchases` | buy one eSIM, at most 10 a second over all workers |
| `lookups` | ask the provider about a purchase without a result |
| `delivery` | send the link, tell the marketplace |
| `prices` | push prices and listings |
| `refunds` | check usage, end the eSIM where the card allows it |
| `settlements` | read what the marketplace pays, work out profit |

**Marketplaces: push and polling.** Push is fast, and polling every 5 minutes finds what push missed. A push only says which order to fetch, so its content is never trusted.

**One eSIM per unit:**

| What happens | What we do |
|---|---|
| The same order comes twice | Same content: the stored order. Other content from the website: 409. From a marketplace: flagged for staff |
| The provider's webhook comes twice | The second one changes nothing |
| No answer from the provider | Send again with the **same** key. A late webhook also settles it |
| Still nothing after 10 minutes | Look the order up at the provider |
| It refuses a repeat | That proves nothing, as the first call may have worked. We look it up before we call it failed |
| A confirmed failure, such as low balance | Staff start a new attempt with a new key, after a look-up of the old ones |
| Two eSIMs after all | One is delivered, the other is kept and flagged, so that staff can claim a credit |

**Delivery.** The buyer gets a link to a page, by email or by marketplace chat. The QR code itself is never sent, so it can still be hidden. If the link has reached someone else, staff end it and get a new one; correcting the buyer's address does that by itself. The QR code is stored with the purchase of its unit, and stays out of logs and the audit log.

## Refunds and profit

| Case | What happens |
|---|---|
| Before activation | The QR code is hidden as soon as the refund is asked for. Staff see "not activated", and the full price is suggested |
| After some days of use | Staff see the usage. The buyer's amount and the provider's credit are entered separately, and the credit can be 0 |
| 1 of 3 | One line for one unit. The other two stay as they are |
| Shopee cancels 1 of 3 before delivery | A unit that was never sent to the provider, or whose purchase failed, ends first and can't be bought any more. One without a known result is held and looked up, never sent again |
| Shopee cancels 1 of 3, and all were bought | A refund opens that names no unit. Staff say which one, its QR code is hidden, and an admin settles it. Until they do, the buyer still sees those already delivered |

On the website, an admin approves each refund and staff pay the buyer outside this system. On a marketplace, the platform decides and we record it. Shopee may name only the item, so staff then confirm which unit it was.

`profit = earned − eSIM cost + provider credit`

| Number | Source |
|---|---|
| Earned, website | what the buyer paid, less a payment fee (0% by default) and refunds |
| Earned, Shopee | first the price less an estimated fee (10%) and refunds, then `order_income.escrow_amount` once the order is completed |
| Earned, Lazada | first the same estimate, then the sum of the order's finance transactions |
| eSIM cost | the USD price of each eSIM bought × the rate of the order |
| Provider credit | the USD amount recorded by staff × the same rate |

- **Rate:** the USD to MYR setting on the day of the order, saved with it. It isn't the bank's rate.
- **The final figure already includes refunds,** so they are not subtracted again.
- **After a refund or cancellation** a marketplace figure only counts as final if it was read at least 14 days later. A figure from Lazada must also be the same in two reads 24 hours apart. Until then the order is shown as an estimate, with the reason.
- **Example:** an eSIM of USD 2.88 sold on Shopee for MYR 17.28 has an estimated profit of 17.28 − 1.73 − 11.52 = MYR 4.03.

**Reports.** The main one is profit by day, channel and country. We picked it because sales alone mislead: fees differ, and one used eSIM that is refunded can cost the profit of several sales. It shows where to change a price or stop selling. Refund rate and best sellers stand beside it. All can be saved as CSV.

## Technology

| Choice | Why | What it costs, and what else we looked at |
|---|---|---|
| **NestJS**, one codebase run as API and worker | Clear modules, and both processes share the same rules | More structure than a small API needs. Separate services would need a way to stay consistent, too much for one team |
| **PostgreSQL** | Partial unique indexes, row locks and `SKIP LOCKED` carry the guarantees | Some migrations are written by hand, as Prisma can't express them |
| **Prisma 7**, fixed at 7.10.1 | Prisma is required, and 7 keeps the schema file and migrations that the task asks to see | Bulk writes are raw SQL, so that a request never runs one query per row |
| **BullMQ on Valkey** | Retries, delays and a rate limit over all workers are built in, and the queue's load stays off the database | One more service, an outbox and a relay. **pg-boss** inside PostgreSQL is simpler and would be enough for our expected volume. We took the rate limit and the separation. Valkey rather than Redis for its BSD licence |
| **Next.js** | The back office and the buyer's page | A UI was optional |
| **Zod, Pino, Vitest, Testcontainers, Playwright** | Checked input, logs without secrets, tests on a real database and in a real browser | |

The code is in `apps/api`, `apps/web`, `apps/mocks` and `packages/domain`. The last one has the pure rules: grouping, limits, prices, profit and the provider's signature.

## Tests and load

After `pnpm install`:

```bash
pnpm test:unit     # rules, without Docker
pnpm test:int      # starts its own PostgreSQL and Valkey in Docker
pnpm check         # lint, types and both of the above
pnpm --filter @esim/web exec playwright install chromium
pnpm --filter @esim/web e2e
```

The browser tests build everything and start a system of their own in Docker. On a host that Playwright has no Chromium for, skip the install and give the path of another one in `E2E_CHROMIUM`.

| Tests | Number | Cover |
|---|---|---|
| Unit | 875 | grouping within all limits, rounding, prices, profit, the signature with the provider's own example |
| Integration | 1,812 | repeated and simultaneous orders and webhooks, time-outs, late results, all refund cases on every channel, settlements, price pushes, roles, and that 1 row and 50 rows take the same number of queries |
| Browser | 131 | each screen and action of the back office, and the buyer's page |

`pnpm perf:check` measures the SQL with 500,000 order items. It needs the `postgres` service from above, or another PostgreSQL in `PERF_DATABASE_URL`, makes a database of its own there, and deletes it afterwards. The slowest query of daily work, a report with one day of 20,000 orders, took 92 ms. A report over a year took up to 698 ms.

<details>
<summary>Load figures</summary>

The figures below come from it, on PostgreSQL 17.10 with default settings, an i7-1065G7 and 7.6 GB of memory. Each is the highest of up to five runs, in milliseconds for the query, not for a whole request.

| Rows | Query | ms |
|---|---|---|
| 400,000 orders | Order lists, all filters | 1.5 to 8 |
| | Order detail / buyer's page | 3 / 3 |
| 484,000 profit rows | Reports over 30 days | 18 to 58 |
| 484,000 profit rows | The same, with one day of 20,000 orders | 33 to 92 |
| 484,000 profit rows | Reports over a year | 219 to 698 |
| | A new markup for all prices | 72 to 88 |
| 400,000 orders | Sweep of unconfirmed marketplace orders | 81 |
| 185,000 due at once | Sweep of settlements | 25 |
| 855,000 events | Sweep of lost profit events | 22 |
| 646,000 purchases | Look for purchases to check | 73 |
| 631,000 deliveries | Sweep of deliveries | 51 |

With ten year reports asked for at once, one was refused as busy, and order lists still took at most 62 ms.

</details>

## Assumptions

- The website sends only paid orders, collects the money itself, and shows our listings.
- The price the channel charged is what counts, even if ours has changed since.
- Fees of 10% (Shopee, Lazada) and 0% (website) stand in for the real contracts. They are settings.
- A website order has at most 50 eSIMs, so that a bug can't buy thousands. This is a setting.
- Marketplace orders from before `MARKETPLACE_GO_LIVE_AT` are ignored. The first poll starts at the moment of the first run. An order first seen when it is already shipped or finished is held for staff, and nothing is bought.
- A signature over a list uses the index as a part of the path, such as `data.data.0.iccid`. The provider's document leaves this open.

## Limits

- **A buyer who saved the QR code before the refund can still install it.** The provider can end only plans in use, and only for some cards. We hide the code, watch for a later activation, then try to end the eSIM and tell staff.
- **Nothing was tried on a live shop.** Error codes, states and texts come from the documentation, for Lazada partly from a copy in a public SDK. Places that rest on a guess are marked `UNCONFIRMED` in the code.
- **Publishing to a real shop isn't ready:** category, brand, pictures and logistics are placeholders.
- If a webhook is lost for an order that succeeded late, after a newer attempt was sent, we never hear of the first. The buyer still gets one eSIM, but we may have paid for two.
- A listing that is live on a marketplace can change only its title. For other changes, archive it first and publish a new one; the products are off sale for a short time.
- **A product that the provider stops selling stays on sale at the marketplace** until its listing is archived and published again without it. The website hides it at once. The dashboard counts such products, and the listing's page names them.
- Shopee gives no email address, so the link goes through its chat, which may block links. Staff can then send it themselves.
- This Compose file is for one machine. In public, the web app needs HTTPS, because its cookie is `Secure`. Chrome and Firefox accept it on `http://localhost`, Safari doesn't.
- Whoever reaches the API's port directly can make up the address by which failed logins are counted. Keep it private. Webhooks need a way in through a proxy, which should limit their number, and must not log query strings or paths under `/order/`.

<details>
<summary>Limits in detail</summary>

**Provider**
- It doesn't say how long it remembers an idempotency key. After an hour we look the order up before sending again.
- A purchase must be sent within 60 seconds of being claimed. A machine that is suspended in between can break that.
- A call that timed out may still take effect later. This is also true for prices at the marketplaces.

**Delivery**
- The buyer's page was not tried on a real phone.

**Marketplaces**
- If a marketplace takes over 10 minutes to show a new item in its search, and its answer was lost, we could create it twice.
- An item that the marketplace reports as existing, but never shows, has to be checked there by hand.

**Marketplace money**
- For Lazada we assume that `transaction_number` is unique, that a page with fewer than 500 rows is the last, and that `end_time` includes that day. If a cancelled item stays "Not paid" there, its order stays an estimate.
- We don't know what Shopee answers about the money of a cancelled order.
- The 14 days and 24 hours are our guess of how long corrections take.
- If a refund could have been counted twice, it is flagged for staff and not corrected. So is one that Shopee pays for a line of which it also cancelled a part: we take it to be about the other units.

**Staff**
- A website item with an unknown SKU can't be refunded before staff have identified it.
- Operations may not see costs, but can work one out from the warning about prices below cost.
- Refused actions are not in the audit log.
- If two people change the same price, the last one wins. Both changes are in the audit log.
- A "yes" to prices below cost also covers a cost that changed in between.
- Best sellers show the product's present destination.
- The screens were seen in Chromium only, and not with a screen reader.

**Running it**
- Stop the API and the worker before a migration, as under [Start](#start).
- The limits on parallel reports and price changes are for each API process.
- The report by destination over a very busy day has little room below 100 ms.
- `pnpm audit` names `effect` and `mysql2`, both brought in by Prisma 7.10.1's command line, which only the `migrate` image has.
- The mocks forget everything when they restart.

</details>

## Next steps

1. Try the adapters in the sandbox of a real shop: categories, pictures, digital delivery, refund messages.
2. Send real email, and add monitoring, alerts and backups.
3. Set the stock of a product to 0 at the marketplaces once the provider stops selling it.
4. Change the variations of a live listing.
5. Let staff mark an archived item as checked by hand.
6. Name the related listings in a listing's description.
7. Profit by month, and a daily summary table once a year's report gets slow.
