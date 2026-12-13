"use strict";
// Business / catalog domain service.
//
// Catalog reads and writes ride iq in the 'w:biz:catalog' namespace,
// order details ride 'fb:thrift_iq', and profile/cover changes ride
// 'w:biz' (wire facts). Parsing is guarded throughout: a catalog or
// order response without its payload node is a structured error, and
// numeric fields are sanitised at the boundary.
Object.defineProperty(exports, "__esModule", { value: true });
exports.BusinessService = exports.MAX_PRODUCT_IMAGE_URLS = void 0;
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
const media_js_1 = require("./media.js");
/** One delete stanza carries at most this many product ids (wire cap). */
const MAX_PRODUCTS_PER_DELETE = 256;
/** Page bound for the getAllCatalogProducts walk (invariant A: every loop is bounded). */
const MAX_CATALOG_PAGES = 32;
const DEFAULT_CATALOG_PAGES = 8;
/** HB-982 addendum 104: most image urls one product carries, either direction (invariant A). */
exports.MAX_PRODUCT_IMAGE_URLS = 32;
/** HB-982 addendum 104: media children one product parse examines (the sibling examined-budget shape). */
const MAX_PRODUCT_MEDIA_EXAMINED = 8192;
const IMAGE_URL_FORBIDDEN = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/**
 * HB-982 addendum 104: a product image url is a locator the host
 * fetches, so it takes the locator discipline at the media cap: a
 * parseable http(s) url with a host, no whitespace or control
 * bytes, at most MAX_MEDIA_LOCATOR_LENGTH chars. An empty or
 * garbage entry names no image. (The media host allowlist does
 * not apply — catalog images live on catalog hosts, not media
 * hosts.)
 */
const isUsableProductImageUrl = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > media_js_1.MAX_MEDIA_LOCATOR_LENGTH || IMAGE_URL_FORBIDDEN.test(value)) {
        return false;
    }
    try {
        const parsed = new URL(value);
        return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0;
    }
    catch {
        return false;
    }
};
const textEncoder = new TextEncoder();
const textNode = (tag, value) => {
    return { tag, attrs: {}, content: textEncoder.encode(value) };
};
const parseProductNode = (node) => {
    const id = (0, iq_js_1.childText)(node, 'id');
    if (!id) {
        throw new errors_js_1.KernelError('service/invalid-response', 'product node carried no id', {});
    }
    const mediaNode = (0, iq_js_1.childOf)(node, 'media');
    const imageUrls = [];
    if (mediaNode) {
        // HB-982 addendum 104: the parse surfaced every url
        // whole — 3.000 urls, empty entries and 100k
        // locators included. The scan runs under an
        // examined budget, the cap counts usable
        // deduplicated urls, and an unusable entry is
        // skipped like an absent one.
        const seenImageUrls = new Set();
        let mediaExamined = 0;
        for (const { tag: imageTag, node: image } of (0, iq_js_1.iterateChildren)(mediaNode)) {
            mediaExamined += 1;
            if (mediaExamined > MAX_PRODUCT_MEDIA_EXAMINED) {
                break;
            }
            if (imageTag !== 'image') {
                continue;
            }
            const url = (0, iq_js_1.childText)(image, 'url');
            if (!isUsableProductImageUrl(url) || seenImageUrls.has(url)) {
                continue;
            }
            seenImageUrls.add(url);
            imageUrls.push(url);
            if (imageUrls.length >= exports.MAX_PRODUCT_IMAGE_URLS) {
                break;
            }
        }
    }
    const statusNode = (0, iq_js_1.childOf)(node, 'status_info');
    const product = {
        id,
        isHidden: node.attrs?.is_hidden === 'true',
        imageUrls
    };
    const assignText = (key, tag) => {
        const value = (0, iq_js_1.childText)(node, tag);
        if (value !== undefined) {
            product[key] = value;
        }
    };
    assignText('name', 'name');
    assignText('description', 'description');
    assignText('retailerId', 'retailer_id');
    assignText('url', 'url');
    assignText('currency', 'currency');
    const priceRaw = (0, iq_js_1.childText)(node, 'price');
    if (priceRaw !== undefined) {
        product.price = (0, iq_js_1.sanitizeInt)(priceRaw, 0);
    }
    if (statusNode) {
        const reviewStatus = (0, iq_js_1.childText)(statusNode, 'status');
        if (reviewStatus !== undefined) {
            product.reviewStatus = reviewStatus;
        }
    }
    return product;
};
/**
 * Parse a list of product nodes with per-item isolation: one malformed
 * node is skipped instead of failing the whole list read. Single-product
 * responses (create/update) keep the strict parseProductNode behaviour.
 */
const parseProductList = (nodes) => {
    const products = [];
    for (const entry of nodes) {
        try {
            products.push(parseProductNode(entry));
        }
        catch {
            // One malformed product node must not kill the whole fetch.
            continue;
        }
    }
    return products;
};
const toProductNode = (productId, input) => {
    // HB-1004 add. 37: snapshot every field (and the imageUrls
    // elements) exactly once, before any guard. The guards used
    // to read the caller's object and the node builder read it
    // again, so a getter flipping between the reads rode the
    // wire coerced ("[object Object]", "Infinity", is_hidden="1")
    // past the HB-908 boundary checks.
    if (!input || typeof input !== 'object') {
        throw new errors_js_1.KernelError('service/invalid-request', 'a product input object is required', {});
    }
    const name = input.name;
    const description = input.description;
    const retailerId = input.retailerId;
    const url = input.url;
    const currency = input.currency;
    const price = input.price;
    const isHidden = input.isHidden;
    const imageUrlsRaw = input.imageUrls;
    // HB-982 addendum 104: the imageUrls snapshot walks under an
    // examined budget with its reads guarded — a lying length
    // claim or a throwing element getter used to ride the spread
    // whole or escape raw. Validation and dedupe run during the
    // walk below; the snapshot only pins the elements.
    let imageUrlsSnapshot;
    if (imageUrlsRaw !== undefined && Array.isArray(imageUrlsRaw)) {
        imageUrlsSnapshot = [];
        let examinedImageUrls = 0;
        try {
            for (const entry of imageUrlsRaw) {
                examinedImageUrls += 1;
                if (examinedImageUrls > exports.MAX_PRODUCT_IMAGE_URLS * 64) {
                    throw new errors_js_1.KernelError('service/invalid-request', `product imageUrls accepts at most ${exports.MAX_PRODUCT_IMAGE_URLS} urls`, {
                        count: examinedImageUrls,
                        max: exports.MAX_PRODUCT_IMAGE_URLS
                    });
                }
                imageUrlsSnapshot.push(entry);
            }
        }
        catch (error) {
            if (error instanceof errors_js_1.KernelError) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'product imageUrls could not be read (an accessor threw)', {});
        }
    }
    const product = {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(retailerId !== undefined ? { retailerId } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(currency !== undefined ? { currency } : {}),
        ...(price !== undefined ? { price } : {}),
        ...(isHidden !== undefined ? { isHidden } : {}),
        ...(imageUrlsRaw !== undefined ? { imageUrls: (imageUrlsSnapshot ?? imageUrlsRaw) } : {})
    };
    // HB-908: textNode and String() stringify almost anything (42 ->
    // "42", {} -> "[object Object]"), so a wrong-typed product field
    // used to ride the wire verbatim while create/update resolved as
    // success, and a non-finite price was silently dropped instead.
    // Every field is validated at this boundary — a wrong type or a
    // non-finite price is a structured refusal, never a coerced wire
    // value or a silent drop.
    if (productId !== undefined && typeof productId !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'product id must be a string when present', {});
    }
    if (product.name !== undefined && typeof product.name !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'product name must be a string when present', {});
    }
    if (product.description !== undefined && typeof product.description !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'product description must be a string when present', {});
    }
    if (product.retailerId !== undefined && typeof product.retailerId !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'product retailerId must be a string when present', {});
    }
    if (product.currency !== undefined && typeof product.currency !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'product currency must be a string when present', {});
    }
    if (product.url !== undefined && typeof product.url !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'product url must be a string when present', {});
    }
    if (product.isHidden !== undefined && typeof product.isHidden !== 'boolean') {
        throw new errors_js_1.KernelError('service/invalid-request', 'product isHidden must be a boolean when present', {});
    }
    const content = [];
    if (productId !== undefined) {
        content.push(textNode('id', productId));
    }
    if (product.name !== undefined) {
        content.push(textNode('name', product.name));
    }
    if (product.description !== undefined) {
        content.push(textNode('description', product.description));
    }
    if (product.retailerId !== undefined) {
        content.push(textNode('retailer_id', product.retailerId));
    }
    // HB-894: a non-array imageUrls (a lone URL string is the
    // natural caller mistake) passed the length guard and then
    // threw a raw TypeError from .map — refuse the wrong shape
    // with a structured error instead.
    if (product.imageUrls !== undefined && !Array.isArray(product.imageUrls)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'product imageUrls must be an array of urls', {});
    }
    // HB-908: a non-string element (42, {}) used to be stringified
    // into a <url> node verbatim; each element must be a string.
    // HB-982 addendum 104: a string alone is not a locator — an
    // empty entry, 'not a url' and a 100k url departed verbatim,
    // and 5.000 urls departed with no count cap. Each entry must
    // be a usable locator (isUsableProductImageUrl); the cap
    // counts unique urls, first copy wins.
    const uniqueImageUrls = [];
    if (product.imageUrls !== undefined) {
        const seenImageUrls = new Set();
        for (const url of product.imageUrls) {
            if (typeof url !== 'string') {
                throw new errors_js_1.KernelError('service/invalid-request', 'product imageUrls must contain only strings', {});
            }
            if (!isUsableProductImageUrl(url)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'product imageUrls must contain only usable http(s) image urls within the locator length cap', {});
            }
            if (seenImageUrls.has(url)) {
                continue;
            }
            if (uniqueImageUrls.length >= exports.MAX_PRODUCT_IMAGE_URLS) {
                throw new errors_js_1.KernelError('service/invalid-request', `product imageUrls accepts at most ${exports.MAX_PRODUCT_IMAGE_URLS} urls`, {
                    count: uniqueImageUrls.length + 1,
                    max: exports.MAX_PRODUCT_IMAGE_URLS
                });
            }
            seenImageUrls.add(url);
            uniqueImageUrls.push(url);
        }
    }
    if (uniqueImageUrls.length > 0) {
        content.push({
            tag: 'media',
            attrs: {},
            content: uniqueImageUrls.map((url) => ({ tag: 'image', attrs: {}, content: [textNode('url', url)] }))
        });
    }
    // HB-908: a wrong-typed price ('15000') used to be dropped
    // silently (Number.isFinite fails on a string) and a non-finite
    // number (NaN, Infinity) the same way, while the call resolved
    // as success with the price missing.
    if (product.price !== undefined) {
        if (typeof product.price !== 'number' || !Number.isFinite(product.price)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'product price must be a finite number when present', {});
        }
        content.push(textNode('price', String(Math.trunc(product.price))));
    }
    if (product.currency !== undefined) {
        content.push(textNode('currency', product.currency));
    }
    if (product.url !== undefined) {
        content.push(textNode('url', product.url));
    }
    return {
        tag: 'product',
        attrs: product.isHidden !== undefined ? { is_hidden: String(product.isHidden) } : {},
        content
    };
};
class BusinessService {
    bus;
    name = 'business';
    iq;
    constructor(port, bus) {
        this.bus = bus;
        this.iq = new iq_js_1.IqClient(port);
    }
    start() { }
    dispose() { }
    async getCatalog(jid, limit, cursor) {
        // HB-952: a non-string or empty jid was dropped by the
        // encoder, so the catalog query departed with no target
        // and resolved as if that target had answered. Refuse it
        // at the boundary (the HB-911 shape).
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'getCatalog requires a non-empty string jid', {});
        }
        const params = [textNode('limit', String((0, iq_js_1.sanitizeLimit)(limit, 10, 100))), textNode('width', '100'), textNode('height', '100')];
        if (cursor) {
            params.push(textNode('after', cursor));
        }
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'w:biz:catalog',
            type: 'get',
            child: { tag: 'product_catalog', attrs: { jid, allow_shop_source: 'true' }, content: params }
        });
        const catalogNode = (0, iq_js_1.childOf)(result, 'product_catalog');
        if (!catalogNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'catalog response carried no product_catalog node', {});
        }
        const paging = (0, iq_js_1.childOf)(catalogNode, 'paging');
        const out = {
            products: parseProductList((0, iq_js_1.childrenNamed)(catalogNode, 'product'))
        };
        const nextCursor = paging ? (0, iq_js_1.childText)(paging, 'after') : undefined;
        if (nextCursor !== undefined) {
            out.nextPageCursor = nextCursor;
        }
        return out;
    }
    /**
     * Fetch a whole catalog by walking getCatalog's cursor chain:
     * the host no longer hand-loops the paging (and cannot loop
     * forever on a repeating cursor). The walk stops after
     * maxPages pages (sanitised, default DEFAULT_CATALOG_PAGES,
     * hard cap MAX_CATALOG_PAGES) or when the server repeats a
     * cursor; `truncated` says whether more pages remained when
     * the walk stopped.
     */
    async getAllCatalogProducts(jid, options) {
        const maxPages = (0, iq_js_1.sanitizeLimit)(options?.maxPages, DEFAULT_CATALOG_PAGES, MAX_CATALOG_PAGES);
        const products = [];
        let cursor;
        let pagesFetched = 0;
        let truncated = false;
        for (;;) {
            const page = await this.getCatalog(jid, options?.limit, cursor);
            products.push(...page.products);
            pagesFetched += 1;
            if (page.nextPageCursor === undefined) {
                break;
            }
            if (pagesFetched >= maxPages || page.nextPageCursor === cursor) {
                truncated = true;
                break;
            }
            cursor = page.nextPageCursor;
        }
        return { products, pagesFetched, truncated };
    }
    async getCollections(jid, limit) {
        // HB-952: same unguarded biz_jid as getCatalog above.
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'getCollections requires a non-empty string jid', {});
        }
        const size = (0, iq_js_1.sanitizeLimit)(limit, 51, 200);
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'w:biz:catalog',
            type: 'get',
            extraAttrs: { smax_id: '35' },
            child: {
                tag: 'collections',
                attrs: { biz_jid: jid },
                content: [textNode('collection_limit', String(size)), textNode('item_limit', String(size)), textNode('width', '100'), textNode('height', '100')]
            }
        });
        const collectionsNode = (0, iq_js_1.childOf)(result, 'collections');
        if (!collectionsNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'collections response carried no collections node', {});
        }
        return {
            collections: (0, iq_js_1.childrenNamed)(collectionsNode, 'collection').map((entry) => ({
                id: (0, iq_js_1.childText)(entry, 'id') ?? '',
                name: (0, iq_js_1.childText)(entry, 'name') ?? '',
                products: parseProductList((0, iq_js_1.childrenNamed)(entry, 'product'))
            }))
        };
    }
    async createProduct(product) {
        // HB-1004 add. 37: one read of isHidden for the defaulting
        // below; toProductNode snapshots the rest.
        const isHidden = product?.isHidden;
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'w:biz:catalog',
            type: 'set',
            child: {
                tag: 'product_catalog_add',
                attrs: { v: '1' },
                content: [toProductNode(undefined, { ...product, isHidden: isHidden ?? false }), textNode('width', '100'), textNode('height', '100')]
            }
        });
        const productNode = (0, iq_js_1.childOf)((0, iq_js_1.childOf)(result, 'product_catalog_add'), 'product');
        if (!productNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'product create response carried no product node', {});
        }
        return parseProductNode(productNode);
    }
    async updateProduct(productId, product) {
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'w:biz:catalog',
            type: 'set',
            child: {
                tag: 'product_catalog_edit',
                attrs: { v: '1' },
                content: [toProductNode(productId, product), textNode('width', '100'), textNode('height', '100')]
            }
        });
        const productNode = (0, iq_js_1.childOf)((0, iq_js_1.childOf)(result, 'product_catalog_edit'), 'product');
        if (!productNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'product update response carried no product node', {});
        }
        return parseProductNode(productNode);
    }
    async deleteProduct(productIds) {
        // HB-894: a non-array argument (a lone id string) reached
        // the batch loop, whose .slice produced another string and
        // whose .map then threw a raw TypeError — refuse the wrong
        // shape at the boundary.
        if (!Array.isArray(productIds)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'deleteProduct requires an array of product ids', {});
        }
        // HB-1004 add. 37: snapshot the ids once, at the head —
        // validation walked the live array and each batch sliced
        // it again after an await, so an element getter (or a
        // mid-flight mutation) sent an empty id the guard never
        // saw while the call reported it deleted.
        const idList = [...productIds];
        // HB-938: the array shape alone was guarded (HB-894), but
        // each element rode textNode, which stringifies anything
        // (42 -> "42", null -> "null", {} -> "[object Object]",
        // Symbol -> a raw TypeError) while the delete resolved as
        // success. Validate every element up front, before any
        // stanza is built (the toProductNode guard shape, HB-908).
        for (const [index, id] of idList.entries()) {
            if (typeof id !== 'string' || id.length === 0) {
                throw new errors_js_1.KernelError('service/invalid-request', 'deleteProduct requires every product id to be a non-empty string', {
                    index,
                    entryType: typeof id
                });
            }
        }
        // One delete stanza carries at most MAX_PRODUCTS_PER_DELETE ids:
        // send a larger list as successive stanzas and sum the per-batch
        // counts, so no requested id is silently dropped. A later batch
        // that fails rejects — partial success is never dressed up as a
        // full one.
        let deleted = 0;
        for (let offset = 0; offset < idList.length; offset += MAX_PRODUCTS_PER_DELETE) {
            const batch = idList.slice(offset, offset + MAX_PRODUCTS_PER_DELETE);
            const result = await this.iq.queryIq({
                to: iq_js_1.SERVER_JID,
                xmlns: 'w:biz:catalog',
                type: 'set',
                child: {
                    tag: 'product_catalog_delete',
                    attrs: { v: '1' },
                    content: batch.map((id) => ({ tag: 'product', attrs: {}, content: [textNode('id', id)] }))
                }
            });
            const deleteNode = (0, iq_js_1.childOf)(result, 'product_catalog_delete');
            if (!deleteNode) {
                throw new errors_js_1.KernelError('service/invalid-response', 'product delete response carried no product_catalog_delete node', {});
            }
            deleted += (0, iq_js_1.sanitizeInt)(deleteNode.attrs?.deleted_count, 0);
        }
        return { deleted };
    }
    async getOrderDetails(orderId, token) {
        // HB-952: a non-string or empty orderId was dropped by the
        // encoder, so the order query departed with no id and
        // resolved as if that order had answered.
        if (typeof orderId !== 'string' || orderId.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'getOrderDetails requires a non-empty string orderId', {});
        }
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'fb:thrift_iq',
            type: 'get',
            extraAttrs: { smax_id: '5' },
            child: {
                tag: 'order',
                attrs: { op: 'get', id: orderId },
                content: [
                    {
                        tag: 'image_dimensions',
                        attrs: {},
                        content: [textNode('width', '100'), textNode('height', '100')]
                    },
                    textNode('token', token ?? '')
                ]
            }
        });
        const orderNode = (0, iq_js_1.childOf)(result, 'order');
        if (!orderNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'order details response carried no order node', {});
        }
        const priceNode = (0, iq_js_1.childOf)(orderNode, 'price');
        if (!priceNode) {
            // An absent price is not a zero total: fabricating one would
            // present an unreadable price as a free order, where every
            // sibling read in this service rejects a missing payload
            // node instead (HB-596).
            throw new errors_js_1.KernelError('service/invalid-response', 'order details response carried no price node', {});
        }
        const price = { total: (0, iq_js_1.sanitizeInt)((0, iq_js_1.childText)(priceNode, 'total'), 0) };
        const currency = (0, iq_js_1.childText)(priceNode, 'currency');
        if (currency !== undefined) {
            price.currency = currency;
        }
        const products = (0, iq_js_1.childrenNamed)(orderNode, 'product').map((entry) => {
            const item = { id: (0, iq_js_1.childText)(entry, 'id') ?? '' };
            const name = (0, iq_js_1.childText)(entry, 'name');
            if (name !== undefined) {
                item.name = name;
            }
            const imageUrl = (0, iq_js_1.childText)((0, iq_js_1.childOf)(entry, 'image'), 'url');
            if (imageUrl !== undefined) {
                item.imageUrl = imageUrl;
            }
            const itemPrice = (0, iq_js_1.childText)(entry, 'price');
            if (itemPrice !== undefined) {
                item.price = (0, iq_js_1.sanitizeInt)(itemPrice, 0);
            }
            const itemCurrency = (0, iq_js_1.childText)(entry, 'currency');
            if (itemCurrency !== undefined) {
                item.currency = itemCurrency;
            }
            const quantity = (0, iq_js_1.childText)(entry, 'quantity');
            if (quantity !== undefined) {
                item.quantity = (0, iq_js_1.sanitizeInt)(quantity, 0);
            }
            return item;
        });
        return { price, products };
    }
    /**
     * Cover photo update. The caller supplies a ready-to-use directPath
     * (or upload id) so this service does not depend on the media
     * upload pipeline; the stanza is the recorded 'w:biz' delta shape.
     */
    async updateCoverPhoto(jid, directPath) {
        void jid;
        // HB-941: a non-string directPath was dropped by the
        // encoder, so the cover-photo stanza departed without an
        // `id` and the call resolved as success. Refuse it at the
        // boundary, before any query.
        if (typeof directPath !== 'string' || directPath.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateCoverPhoto requires a non-empty string directPath', {});
        }
        await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'w:biz',
            type: 'set',
            child: {
                tag: 'business_profile',
                attrs: { v: '3', mutation_type: 'delta' },
                content: [{ tag: 'cover_photo', attrs: { id: directPath, op: 'update' } }]
            }
        });
    }
    async removeCoverPhoto(jid, photoId) {
        void jid;
        // HB-941: same hole as updateCoverPhoto — a non-string or
        // empty photoId departed as a cover-photo stanza with no
        // usable `id`. Refuse it at the boundary, before any query.
        if (typeof photoId !== 'string' || photoId.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'removeCoverPhoto requires a non-empty string photoId', {});
        }
        await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'w:biz',
            type: 'set',
            child: {
                tag: 'business_profile',
                attrs: { v: '3', mutation_type: 'delta' },
                content: [{ tag: 'cover_photo', attrs: { op: 'delete', id: photoId } }]
            }
        });
        this.bus?.emit('settings.update', { coverPhoto: 'removed' });
    }
}
exports.BusinessService = BusinessService;
//# sourceMappingURL=business.js.map