import { type Channel, type Decimal, type LimitViolation, money, type PricingRule, toText } from '@esim/domain';
import { HttpStatus, Injectable, Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock, ClockModule } from '../clock.js';
import { lockListings } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { ApiError, busy } from '../http/api-error.js';
import { atMost } from '../http/at-most.js';
import { check, notFound } from '../http/refusal.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { OutboxService } from '../outbox/outbox.service.js';
import {
  brokenLimits,
  type BrokenLimit,
  changedPrices,
  costMyr,
  LISTED,
  lossOf,
  lockListed,
  lockListedWith,
  lockPricing,
  newlyBroken,
  type PriceBook,
  type PricedVariation,
  priceOf,
  readPriceBook,
  type Setting,
  withOverrides,
} from './price-book.js';

export interface PriceChange {
  productId: string;
  /** Null removes the override. */
  overrideMyr: string | null;
}

export interface ChannelSettings {
  estimatedFeePct: string;
  /** Null means no limit. */
  maxVariations: number | null;
  maxPriceRatio: string | null;
}

export interface SettingsPreview {
  /** How many prices in listings would change. */
  changed: Record<Channel, number>;
  /** Why it would be refused. */
  violations: BrokenLimit[];
  /** What would have to be confirmed. */
  belowCost: {
    /** With a markup under 1. Then only overrides are among the prices. */
    isEveryDefault: boolean;
    prices: LossView[];
  };
}

/** A price under the cost, for staff. */
interface LossView {
  channel: Channel;
  productId: string;
  productCode: string;
  priceMyr: string;
  /** Only for those who may see it. */
  costMyr?: string;
}

/** A product whose cost has changed. */
export interface CostChange {
  productId: string;
  oldUsd: string;
}

/** What new costs have done. Without amounts, as it is logged. */
export interface CostEffects {
  /** How many prices are under the cost now that weren't before, also of unlisted products. */
  belowCost: Record<Channel, number>;
  /** How many listings went into breach. */
  breached: number;
}

/** What a product sells at on a channel, whether a listing has it or not. */
interface ProductPrice {
  channel: Channel;
  productId: string;
  productCode: string;
  product: { netPriceUsd: Decimal };
  overrideMyr: Decimal | null;
}

/** A price under what the eSIM costs us. */
interface Loss {
  channel: Channel;
  productId: string;
  productCode: string;
  price: Decimal;
  cost: Decimal;
}

/**
 * Changes of prices are made one after the other anyway. Whoever waits for that in the database has a
 * connection, and a dozen of them had all: requests about anything else then failed.
 */
const MAX_RUNNING = 2;
const MAX_WAITING = 20;
const limited = atMost(MAX_RUNNING, MAX_WAITING, () => busy('changes of prices', 5));

/** Changes what we ask for an eSIM, and keeps every listing within its channel's limits. */
@Injectable()
export class PricingService {
  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  /** All of `changes` or none. Returns how many differ from before. */
  setOverrides(
    channel: Channel,
    changes: PriceChange[],
    /** `showCosts`: whether an error may say what an eSIM costs us. */
    { confirmBelowCost, showCosts = false }: { confirmBelowCost: boolean; showCosts?: boolean },
    actorId: string,
  ): Promise<{ changed: number }> {
    // By product id, as every writer of ChannelPrice does.
    const wanted = new Map(
      [...changes]
        .sort((a, b) => (a.productId < b.productId ? -1 : 1))
        .map(({ productId, overrideMyr }) => [
          productId,
          overrideMyr === null ? null : money(overrideMyr),
        ]),
    );
    const productIds = [...wanted.keys()];
    return this.inTurn(async (tx) => {
      const listingIds = await lockListedWith(tx, channel, productIds);
      const products = await tx.$queryRaw<
        { id: string; productCode: string; netPriceUsd: string; overrideMyr: string | null }[]
      >`
        SELECT p.id, p."productCode", p."netPriceUsd"::text, cp."overrideMyr"::text
        FROM "ProviderProduct" p
        LEFT JOIN "ChannelPrice" cp ON cp."productId" = p.id AND cp.channel = ${channel}::"Channel"
        WHERE p.id = ANY(${productIds}::uuid[]) ORDER BY p.id`;
      if (products.length < productIds.length) {
        throw notFound({ code: 'PRODUCT_NOT_FOUND', message: 'One of the products does not exist' });
      }
      const changed = products.filter(({ id, overrideMyr }) => {
        const next = wanted.get(id)!;
        if (overrideMyr === null || next === null) return overrideMyr !== null || next !== null;
        return !next.equals(overrideMyr);
      });
      if (changed.length === 0) return { changed: 0 };

      const before = await readPriceBook(tx, listingIds);
      const after = withOverrides(before, channel, wanted);
      refuseBroken(newlyBroken(before, after));
      if (!confirmBelowCost) {
        const { usdMyrRate } = after.setting;
        const priced = changed.map(({ id, productCode, netPriceUsd }) => ({
          channel,
          productId: id,
          productCode,
          price: priceOf(after.setting, {
            product: { netPriceUsd: money(netPriceUsd) },
            overrideMyr: wanted.get(id)!,
          }),
          cost: costMyr(money(netPriceUsd), usdMyrRate),
        }));
        refuseLosses(priced.filter(isLoss), showCosts);
      }

      const removed = changed.filter(({ id }) => wanted.get(id) === null).map(({ id }) => id);
      const set = changed.filter(({ id }) => wanted.get(id) !== null);
      await tx.$executeRaw`
        DELETE FROM "ChannelPrice"
        WHERE channel = ${channel}::"Channel" AND "productId" = ANY(${removed}::uuid[])`;
      await tx.$executeRaw`
        INSERT INTO "ChannelPrice" (channel, "productId", "overrideMyr", "setById")
        SELECT ${channel}::"Channel", new.id, new.price::numeric, ${actorId}::uuid
        FROM unnest(${set.map(({ id }) => id)}::uuid[],
          ${set.map(({ id }) => toText(wanted.get(id)!))}::text[]) AS new(id, price)
        ORDER BY new.id
        ON CONFLICT (channel, "productId") DO UPDATE SET "overrideMyr" = EXCLUDED."overrideMyr",
          "setById" = EXCLUDED."setById", "updatedAt" = now()`;
      await this.audit.record(
        tx,
        changed.map(({ id, overrideMyr }) => {
          const next = wanted.get(id)!;
          return {
            actorId,
            action: 'price.override',
            entity: 'ProviderProduct',
            entityId: id,
            before: { channel, overrideMyr },
            after: { channel, overrideMyr: next && toText(next) },
          };
        }),
      );
      await this.apply(tx, after, changedPrices(before, after));
      return { changed: changed.length };
    });
  }

  /** Sends the prices of a listing again that the marketplace refused. Returns how many. */
  pushAgain(listingId: string, actorId: string): Promise<{ queued: number }> {
    return this.db.runInTransaction(async (tx) => {
      await lockListings(tx, [listingId]);
      const listing = await tx.listing.findUnique({ where: { id: listingId } });
      if (!listing) throw notFound({ code: 'LISTING_NOT_FOUND', message: 'No such listing' });
      const { channel, status, externalItemId, limitBreach } = listing;
      if (channel === 'WEBSITE' || status !== 'LIVE' || externalItemId === null) {
        check({ code: 'NOT_ON_MARKETPLACE', message: 'This listing is not live on a marketplace' });
      }
      if (limitBreach) {
        check({
          code: 'LIMIT_BREACH',
          message: 'This listing breaks a limit of its channel. Change its prices first',
        });
      }
      const { count } = await tx.listingVariation.updateMany({
        where: { listingId, active: true, pushStatus: 'FAILED' },
        data: { pushStatus: 'PENDING', pushError: null },
      });
      if (count === 0) {
        check({ code: 'NOTHING_FAILED', message: 'No price of this listing has failed' });
      }
      await this.audit.record(tx, [
        {
          actorId,
          action: 'price.push',
          entity: 'Listing',
          entityId: listingId,
          before: { failed: count },
          after: null,
        },
      ]);
      await this.outbox.add(tx, [{ type: 'listing.prices_changed', entityId: listingId }]);
      return { queued: count };
    });
  }

  /** The current rule, and what the channels take. */
  async settings() {
    const [pricing, channels] = await Promise.all([
      this.db.pricingSetting.findFirstOrThrow({
        orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
        include: { createdBy: { select: { id: true, name: true } } },
      }),
      this.db.channelConfig.findMany({ orderBy: { channel: 'asc' } }),
    ]);
    const { id, markup, usdMyrRate, effectiveFrom, createdBy } = pricing;
    return {
      pricing: {
        id,
        markup: money(markup).toFixed(),
        usdMyrRate: money(usdMyrRate).toFixed(),
        effectiveFrom,
        createdBy,
      },
      channels: channels.map(
        ({ channel, maxTiers, maxVariations, maxPriceRatio, estimatedFeePct }) => ({
          channel,
          maxTiers,
          maxVariations,
          maxPriceRatio: maxPriceRatio && money(maxPriceRatio).toFixed(),
          estimatedFeePct: money(estimatedFeePct).toFixed(),
        }),
      ),
    };
  }

  /** What `saveSettings` would do now. */
  async previewSettings(rule: PricingRule): Promise<SettingsPreview> {
    const listed = await this.db.listing.findMany({
      where: { status: { in: LISTED } },
      select: { id: true },
    });
    const before = await readPriceBook(
      this.db,
      listed.map(({ id }) => id),
    );
    const after = withRule(before, rule);
    const changed = new Set(changedPrices(before, after).map(({ id }) => id));
    const { isEveryDefault, losses } = newLosses(await readPrices(this.db), before, after);
    const count = (channel: Channel) =>
      after.listings
        .filter((listing) => listing.channel === channel)
        .flatMap(({ variations }) => variations)
        .filter(({ id }) => changed.has(id)).length;
    return {
      changed: { WEBSITE: count('WEBSITE'), SHOPEE: count('SHOPEE'), LAZADA: count('LAZADA') },
      violations: newlyBroken(before, after, { ignoreRounding: true }),
      belowCost: { isEveryDefault, prices: losses.map((loss) => viewOf(loss, true)) },
    };
  }

  /** `basedOn` is the setting that staff saw. Returns the id of the one that applies now. */
  saveSettings(
    rule: PricingRule,
    { basedOn, confirmBelowCost }: { basedOn: string; confirmBelowCost: boolean },
    actorId: string,
  ): Promise<{ id: string }> {
    return this.inTurn(async (tx) => {
      const listingIds = await lockListed(tx);
      const before = await readPriceBook(tx, listingIds);
      const { setting } = before;
      check(
        setting.id === basedOn
          ? null
          : {
              code: 'SETTINGS_CHANGED',
              message: 'Someone else has changed the settings meanwhile. Look at them again',
            },
      );
      const after = withRule(before, rule);
      const isSame = (['markup', 'usdMyrRate'] as const).every((name) =>
        setting[name].equals(after.setting[name]),
      );
      if (isSame) return { id: setting.id };
      refuseBroken(newlyBroken(before, after, { ignoreRounding: true }));
      if (!confirmBelowCost) {
        const { isEveryDefault, losses } = newLosses(await readPrices(tx), before, after);
        if (isEveryDefault) {
          throw belowCost(
            'With a markup under 1, every default price is below cost. Confirm that, and ' +
              'any overrides that are listed',
            losses,
            true,
          );
        }
        refuseLosses(losses, true);
      }
      const { id } = await tx.pricingSetting.create({
        data: {
          markup: after.setting.markup.toFixed(),
          usdMyrRate: after.setting.usdMyrRate.toFixed(),
          effectiveFrom: await this.clock.now(tx),
          createdById: actorId,
        },
        select: { id: true },
      });
      await this.audit.record(tx, [
        {
          actorId,
          action: 'settings.pricing',
          entity: 'PricingSetting',
          entityId: id,
          before: textsOf(setting),
          after: textsOf(after.setting),
        },
      ]);
      await this.apply(tx, after, changedPrices(before, after));
      return { id };
    });
  }

  /** What a channel charges and allows. */
  saveChannel(channel: Channel, wanted: ChannelSettings, actorId: string): Promise<void> {
    return this.inTurn(async (tx) => {
      const before = await readPriceBook(tx, await lockListed(tx, channel));
      const { maxVariations, maxPriceRatio, estimatedFeePct } =
        await tx.channelConfig.findUniqueOrThrow({ where: { channel } });
      const old: ChannelSettings = {
        estimatedFeePct: money(estimatedFeePct).toFixed(),
        maxVariations,
        maxPriceRatio: maxPriceRatio && money(maxPriceRatio).toFixed(),
      };
      const isSame = (Object.keys(old) as (keyof ChannelSettings)[]).every(
        (name) => old[name] === wanted[name],
      );
      if (isSame) return;
      const limits = {
        ...before.limits[channel],
        maxVariations: wanted.maxVariations,
        maxPriceRatio: wanted.maxPriceRatio === null ? null : money(wanted.maxPriceRatio),
      };
      const after: PriceBook = { ...before, limits: { ...before.limits, [channel]: limits } };
      refuseBroken(newlyBroken(before, after));
      await tx.channelConfig.update({ where: { channel }, data: wanted });
      await this.audit.record(tx, [
        {
          actorId,
          action: 'settings.channel',
          entity: 'ChannelConfig',
          entityId: channel,
          before: old,
          after: wanted,
        },
      ]);
      await this.apply(tx, after, []);
    });
  }

  /** For whoever changes costs. Before that, in the same transaction: listings come first. */
  async lockAll(tx: Tx): Promise<void> {
    await lockPricing(tx);
    await lockListed(tx);
  }

  /** For changes of prices by staff. 503 if too many wait. */
  private inTurn<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return limited(() =>
      this.db.runInTransaction(async (tx) => {
        await lockPricing(tx);
        return work(tx);
      }),
    );
  }

  /**
   * Saves what new costs of these products mean for the listings. Call `lockAll` first. A cost can't
   * be refused: a listing that breaks a limit with it is flagged, and its prices are held back.
   * Returns what staff have to be told.
   */
  async onCostChange(tx: Tx, costs: CostChange[]): Promise<CostEffects> {
    // All of them, although only some have new prices. They are locked already.
    const book = await readPriceBook(tx, await lockListed(tx));
    const isRepriced = new Set(costs.map(({ productId }) => productId));
    const changed = book.listings.flatMap(({ variations }) =>
      variations.filter(
        ({ productId, overrideMyr }) => overrideMyr === null && isRepriced.has(productId),
      ),
    );
    const breached = await this.apply(tx, book, changed);

    const oldCosts = new Map(costs.map(({ productId, oldUsd }) => [productId, money(oldUsd)]));
    const isNewLoss = (price: ProductPrice) => {
      const oldUsd = oldCosts.get(price.productId);
      if (!oldUsd || lossOf(book.setting, price).isZero()) return false;
      return lossOf(book.setting, { ...price, product: { netPriceUsd: oldUsd } }).isZero();
    };
    const losses = (await readPrices(tx)).filter(isNewLoss);
    const count = (channel: Channel) => losses.filter((each) => each.channel === channel).length;
    return {
      belowCost: { WEBSITE: count('WEBSITE'), SHOPEE: count('SHOPEE'), LAZADA: count('LAZADA') },
      breached,
    };
  }

  /**
   * Saves what new prices or limits mean for the listings in `after`, which are locked: whether each
   * one is in breach, which prices the marketplaces don't have yet, and the jobs that send them.
   * Nothing is queued for a listing in breach. Once it no longer is, that brings what was held back.
   * Returns how many listings went into breach.
   */
  private async apply(tx: Tx, after: PriceBook, changed: PricedVariation[]): Promise<number> {
    const isBreached = new Set(
      after.listings.filter((each) => brokenLimits(after, each).length > 0).map(({ id }) => id),
    );
    const isChanged = new Set(changed.map(({ id }) => id));
    const onMarketplace = after.listings.filter(({ channel }) => channel !== 'WEBSITE');
    const unsent = onMarketplace.flatMap(({ variations }) =>
      variations.filter(({ id }) => isChanged.has(id)),
    );
    // Also if the marketplace accepted this very price last: another one may be on its way there.
    await tx.$executeRaw`
      UPDATE "ListingVariation" SET "pushStatus" = 'PENDING', "pushError" = NULL, "updatedAt" = now()
      WHERE id = ANY(${unsent.map(({ id }) => id)}::uuid[])`;

    const toPush = onMarketplace.filter(
      ({ id, status, limitBreach, variations }) =>
        status === 'LIVE' &&
        !isBreached.has(id) &&
        (limitBreach || variations.some((variation) => isChanged.has(variation.id))),
    );
    const toSave = after.listings.filter(
      (each) => each.limitBreach !== isBreached.has(each.id) || toPush.includes(each),
    );
    // New prices get 24 hours of their own to be answered.
    await tx.$executeRaw`
      UPDATE "Listing" SET "limitBreach" = id = ANY(${[...isBreached]}::uuid[]),
        "pushFailingSince" = NULL, "updatedAt" = now()
      WHERE id = ANY(${toSave.map(({ id }) => id)}::uuid[])`;
    await this.outbox.add(
      tx,
      toPush.map(({ id }) => ({ type: 'listing.prices_changed', entityId: id })),
    );
    return after.listings.filter(({ id, limitBreach }) => !limitBreach && isBreached.has(id)).length;
  }
}

const withRule = (book: PriceBook, rule: PricingRule): PriceBook => ({
  ...book,
  setting: { id: book.setting.id, markup: money(rule.markup), usdMyrRate: money(rule.usdMyrRate) },
});

const textsOf = ({ markup, usdMyrRate }: { markup: Decimal; usdMyrRate: Decimal }) => ({
  markup: markup.toFixed(),
  usdMyrRate: usdMyrRate.toFixed(),
});

const isLoss = ({ price, cost }: Loss) => price.lessThan(cost);

/** Every product on every channel. */
export async function readPrices(tx: Tx): Promise<ProductPrice[]> {
  const rows = await tx.$queryRaw<
    {
      channel: Channel;
      productId: string;
      productCode: string;
      netPriceUsd: string;
      overrideMyr: string | null;
    }[]
  >`
    SELECT c.channel::text AS channel, p.id AS "productId", p."productCode",
      p."netPriceUsd"::text, cp."overrideMyr"::text
    FROM "ProviderProduct" p CROSS JOIN "ChannelConfig" c
    LEFT JOIN "ChannelPrice" cp ON cp.channel = c.channel AND cp."productId" = p.id
    ORDER BY c.channel, p."productCode"`;
  return rows.map(({ netPriceUsd, overrideMyr, ...row }) => ({
    ...row,
    product: { netPriceUsd: money(netPriceUsd) },
    overrideMyr: overrideMyr === null ? null : money(overrideMyr),
  }));
}

/** The prices that lose money under the new rule, and more than under the old one. */
const biggerLosses = (prices: ProductPrice[], before: Setting, after: Setting) =>
  prices
    .filter((each) => lossOf(after, each).greaterThan(lossOf(before, each)))
    .map((each): Loss & { isOverride: boolean } => ({
      channel: each.channel,
      productId: each.productId,
      productCode: each.productCode,
      price: priceOf(after, each),
      cost: costMyr(each.product.netPriceUsd, after.usdMyrRate),
      isOverride: each.overrideMyr !== null,
    }));

/** What a new rule would sell below cost, or further below it than now. */
function newLosses(prices: ProductPrice[], before: PriceBook, after: PriceBook) {
  const losses = biggerLosses(prices, before.setting, after.setting);
  const isEveryDefault = after.setting.markup.lessThan('1');
  return {
    isEveryDefault,
    losses: isEveryDefault ? losses.filter(({ isOverride }) => isOverride) : losses,
  };
}

function refuseLosses(losses: Loss[], showCosts: boolean): void {
  if (losses.length === 0) return;
  throw belowCost('These prices are below what the eSIMs cost. Confirm them', losses, showCosts);
}

const belowCost = (message: string, losses: Loss[], showCosts: boolean) =>
  new ApiError(HttpStatus.CONFLICT, {
    code: 'BELOW_COST',
    message,
    details: losses.map((loss) => viewOf(loss, showCosts)),
  });

const viewOf = (
  { channel, productId, productCode, price, cost }: Loss,
  showCosts: boolean,
): LossView => ({
  channel,
  productId,
  productCode,
  priceMyr: toText(price),
  ...(showCosts && { costMyr: toText(cost) }),
});

const MESSAGES: Partial<Record<LimitViolation['code'], string>> = {
  PRICE_RATIO: 'The highest price of a listing would be too far above its lowest',
  TOO_MANY_VARIATIONS: 'A listing has more variations than that',
};

function refuseBroken(broken: BrokenLimit[]): void {
  const [first] = broken;
  if (!first) return;
  const { code, message } = first.violation;
  throw new ApiError(HttpStatus.CONFLICT, {
    code,
    message: MESSAGES[code] ?? message,
    details: broken,
  });
}

@Module({
  imports: [ClockModule, AuditModule, OutboxModule],
  providers: [PricingService],
  exports: [PricingService],
})
export class PricingModule {}
