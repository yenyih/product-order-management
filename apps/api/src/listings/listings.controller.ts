import { Body, Controller, Get, HttpCode, HttpStatus, Module, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import { Channel, ListingStatus, ProductType, PushStatus } from '../generated/prisma/client.js';
import { flag, id, text } from '../http/input.js';
import { limit } from '../http/paging.js';
import { ListingLists } from './listing-lists.service.js';
import type { ListingContents } from './listing-rules.js';
import { ListingService, ListingsModule } from './listing.service.js';

/** More than any channel allows, and more than there are products. */
const MAX_VARIATIONS = 600;

const label = z.string().trim().pipe(text(50));
const options = z
  .array(label)
  .max(MAX_VARIATIONS)
  .refine((labels) => new Set(labels).size === labels.length, 'Each option can be named once');
const contentFields = {
  destination: id,
  productType: z.enum(ProductType),
  title: z.string().trim().pipe(text(255)),
  tier1Name: label,
  tier2Name: label,
  options1: options,
  options2: options,
  variations: z
    .array(z.strictObject({ productId: id.toLowerCase(), option1: label, option2: label }))
    .max(MAX_VARIATIONS)
    .refine((all) => new Set(all.map(({ productId }) => productId)).size === all.length, {
      error: 'Each product can be named once',
    })
    .refine(
      (all) =>
        new Set(all.map(({ option1, option2 }) => JSON.stringify([option1, option2]))).size ===
        all.length,
      'Each pair of options can be used once',
    ),
};
const contentsOf = <T extends z.infer<z.ZodObject<typeof contentFields>>>({
  destination,
  productType,
  title,
  tier1Name,
  tier2Name,
  options1,
  options2,
  variations,
}: T): ListingContents => ({
  destinationId: destination,
  productType,
  title,
  tier1Name,
  tier2Name,
  options1,
  options2,
  variations,
});
/** Reports one variation only: they tend to be wrong together. */
const usesKnownOptions = ({
  options1,
  options2,
  variations,
}: Pick<ListingContents, 'options1' | 'options2' | 'variations'>) =>
  variations.every(({ option1, option2 }) => options1.includes(option1) && options2.includes(option2));
const UNKNOWN_OPTION = {
  error: 'A variation uses an option that is not in the list',
  path: ['variations'],
};
const createInput = z
  .strictObject({ channel: z.enum(Channel), ...contentFields })
  .refine(usesKnownOptions, UNKNOWN_OPTION);
const validateInput = z
  .strictObject({
    channel: z.enum(Channel),
    ...contentFields,
    /** The listing that is being edited, whose own products aren't taken. */
    listingId: id.optional(),
  })
  .refine(usesKnownOptions, UNKNOWN_OPTION);
const version = z.int().positive();
const versionInput = z.strictObject({ version });
const saveInput = z
  .strictObject({ version, ...contentFields })
  .refine(usesKnownOptions, UNKNOWN_OPTION);

const search = z.string().trim().pipe(text(100)).optional();
const listQuery = z.strictObject({
  channel: z.enum(Channel).optional(),
  destination: id.optional(),
  productType: z.enum(ProductType).optional(),
  status: z.enum(ListingStatus).optional(),
  search,
  breach: flag.optional(),
  marketplace: z.enum(PushStatus).optional(),
  cursor: id.optional(),
  limit,
});
const productsQuery = z
  .strictObject({
    channel: z.enum(Channel).optional(),
    unlisted: flag.optional(),
    destination: id.optional(),
    productType: z.enum(ProductType).optional(),
    search,
    onSale: flag.optional(),
    cursor: text(200).optional(),
    limit,
  })
  .refine(({ unlisted, channel }) => unlisted === undefined || channel !== undefined, {
    error: 'Say on which channel',
    path: ['channel'],
  });

@Controller('admin/listings')
export class ListingsController {
  constructor(
    private readonly lists: ListingLists,
    private readonly listings: ListingService,
  ) {}

  @Get()
  @RequirePermission('listings.view')
  list(
    @CurrentUser() staff: CurrentStaff,
    @Query({ schema: listQuery }) query: z.output<typeof listQuery>,
  ) {
    return this.lists.list(query, staff.role);
  }

  @Post()
  @RequirePermission('listings.edit')
  create(
    @CurrentUser() staff: CurrentStaff,
    @Body({ schema: createInput }) body: z.output<typeof createInput>,
  ) {
    return this.listings.create(body.channel, contentsOf(body), staff.id);
  }

  @Post('validate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('listings.edit')
  validate(@Body({ schema: validateInput }) body: z.output<typeof validateInput>) {
    return this.listings.validate(body.channel, contentsOf(body), body.listingId);
  }

  @Get('choices')
  @RequirePermission('listings.view')
  choices() {
    return this.lists.choices();
  }

  @Get(':id')
  @RequirePermission('listings.view')
  detail(@CurrentUser() staff: CurrentStaff, @Param('id', { schema: id }) listingId: string) {
    return this.lists.detail(listingId, staff.role);
  }

  @Post(':id/publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('listings.edit')
  publish(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) listingId: string,
    @Body({ schema: versionInput }) body: z.output<typeof versionInput>,
  ) {
    return this.listings.publish(listingId, body.version, staff.id);
  }

  @Post(':id/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('listings.edit')
  archive(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) listingId: string,
    @Body({ schema: versionInput }) body: z.output<typeof versionInput>,
  ) {
    return this.listings.archive(listingId, body.version, staff.id);
  }

  @Post(':id/sync')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('listings.edit')
  sync(@CurrentUser() staff: CurrentStaff, @Param('id', { schema: id }) listingId: string) {
    return this.listings.sync(listingId, staff.id);
  }

  @Put(':id')
  @RequirePermission('listings.edit')
  save(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) listingId: string,
    @Body({ schema: saveInput }) body: z.output<typeof saveInput>,
  ) {
    return this.listings.save(listingId, body.version, contentsOf(body), staff.id);
  }
}

@Controller('admin/products')
export class ProductsController {
  constructor(private readonly lists: ListingLists) {}

  @Get()
  @RequirePermission('listings.view')
  list(
    @CurrentUser() staff: CurrentStaff,
    @Query({ schema: productsQuery }) query: z.output<typeof productsQuery>,
  ) {
    return this.lists.products(query, staff.role);
  }
}

/** For the API only. */
@Module({
  imports: [ListingsModule],
  controllers: [ListingsController, ProductsController],
  providers: [ListingLists],
})
export class AdminListingsModule {}
