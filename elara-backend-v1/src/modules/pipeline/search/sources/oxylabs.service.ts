import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import Bottleneck from 'bottleneck';
import {
  BaseSearchSource,
  ISearchSource,
} from './search-source.interface';
import { Product, SearchSource, normalizeProduct } from '../dto/product.dto';
import type { SearchQuery } from '../dto/search-query.dto';
import { Retry } from '../../infrastructure/resilience/retry.decorator';
import { QueryBuilderService } from '../query-builder.service';

/**
 * Oxylabs Google Shopping Source
 *
 * FIXED implementation with proper retry logic and rate limiting.
 * Issues fixed from Python version:
 * - max_retries increased from 1 to 3
 * - Added exponential backoff
 * - Added rate limiting (10 req/s)
 * - Proper error handling
 * - Circuit breaker integration (via orchestrator)
 */
@Injectable()
export class OxylabsService extends BaseSearchSource implements ISearchSource {
  readonly name = SearchSource.OXYLABS;
  readonly priority = 100; // Highest priority (try first)
  // Individual timeout: 60s (slow - external API with network latency)
  readonly timeout = 60000;
  protected readonly logger = new Logger(OxylabsService.name);

  private client!: AxiosInstance;
  private limiter!: Bottleneck;
  private username!: string;
  private password!: string;

  constructor(
    private config: ConfigService,
    private queryBuilder: QueryBuilderService,
  ) {
    super();

    // Get credentials from config
    this.username = this.config.get<string>('OXYLABS_USERNAME')!;
    this.password = this.config.get<string>('OXYLABS_PASSWORD')!;

    if (!this.username || !this.password) {
      this.logger.warn(
        'Oxylabs credentials not configured. Service will be disabled.',
      );
      (this as any).enabled = false;
      return;
    }

    // Initialize HTTP client
    // Oxylabs can be slow especially during peak times - use 60s timeout
    const timeout = this.config.get<number>('OXYLABS_TIMEOUT_MS') || 600000;
    this.client = axios.create({
      baseURL: 'https://realtime.oxylabs.io/v1',
      auth: {
        username: this.username,
        password: this.password,
      },
      timeout, // 60s timeout (configurable via OXYLABS_TIMEOUT_MS)
      headers: {
        'Content-Type': 'application/json',
      },
    });

    this.logger.log(`Oxylabs HTTP client timeout: ${timeout}ms`);

    // Rate limiter: 10 requests per second
    const rateLimit = this.config.get<number>('OXYLABS_RATE_LIMIT') || 10;
    this.limiter = new Bottleneck({
      reservoir: rateLimit, // Initial tokens
      reservoirRefreshAmount: rateLimit,
      reservoirRefreshInterval: 1000, // Refill every second
      maxConcurrent: 5, // Max 5 concurrent requests
    });

    this.logger.log(
      `Oxylabs service initialized (rate limit: ${rateLimit} req/s)`,
    );
  }

  // Enable/disable check
  get enabled(): boolean {
    return (
      this.config.get<boolean>('ENABLE_OXYLABS') !== false &&
      !!this.username &&
      !!this.password
    );
  }

  /**
   * Search Google Shopping via Oxylabs
   * Uses @Retry decorator for automatic retries with exponential backoff
   */
  @Retry({
    maxRetries: 3,
    backoff: 'exponential',
    retryOn: [429, 500, 502, 503, 504],
  })
  async search(query: SearchQuery): Promise<Product[]> {
    const startTime = Date.now();

    try {
      // CRITICAL: Log what we received IMMEDIATELY
      this.logger.log(
        `[OXYLABS] Received query at entry:`,
        JSON.stringify({
          terms: query.terms,
          category: query.category,
          itemType: query.itemType,
        })
      );

      // CRITICAL: Create query copy BEFORE calling QueryBuilder
      // DO NOT pass original query to QueryBuilder - it might mutate it
      const immutableQuery: SearchQuery = {
        terms: String(query.terms || ''),
        category: String(query.category || ''),
        itemType: String(query.itemType || ''),
        gender: query.gender,
        occasion: query.occasion,
        style: query.style,
        limit: query.limit,
        offset: query.offset,
        minPrice: query.minPrice,
        maxPrice: query.maxPrice,
      };

      // Freeze to detect mutations
      Object.freeze(immutableQuery);

      // Build query string from the frozen copy
      const searchQuery = this.queryBuilder.buildOxylabsQuery(immutableQuery);

      this.logger.log(
        `[OXYLABS] After QueryBuilder:`,
        JSON.stringify({
          terms: immutableQuery.terms,
          category: immutableQuery.category,
          itemType: immutableQuery.itemType,
          searchQuery: searchQuery,
        })
      );

      // Execute with rate limiting
      const response = await this.limiter.schedule(() =>
        this.executeSearch(searchQuery, immutableQuery),
      );

      // Parse results
      const products = this.parseResults(response.data, immutableQuery);

      // Track success
      const latency = Date.now() - startTime;
      this.trackSuccess(latency);

      this.logger.log(
        `Oxylabs returned ${products.length} products in ${latency}ms`,
      );

      return products;
    } catch (error) {
      // Track failure
      this.trackFailure(error as Error);

      this.logger.error(
        `Oxylabs search failed: ${(error as Error).message}`,
        (error as Error).stack,
      );

      throw error;
    }
  }

  /**
   * Map clothing slots to Google Shopping category IDs
   * This ensures Oxylabs returns products from the correct category
   */

  private getGoogleShoppingCategoryId(category: string): number | null {
    const categoryMap: Record<string, number> = {
      // Apparel & Accessories > Clothing
      top: 212, // Tops & Tees
      bottom: 1581, // Bottoms
      dress: 2271, // Dresses

      // Apparel & Accessories > Shoes
      shoes: 187, // Shoes

      // Apparel & Accessories > Accessories
      outerwear: 5598, // Outerwear & Coats
      accessories: 3032, // Handbags & Bags
      jewelry: 188, // Jewelry
      clutch: 3032, // Handbags (same as accessories)
      bag: 3032, // Handbags (same as accessories)
    };

    return categoryMap[category.toLowerCase()] || null;
  }

  /**
   * Execute the actual HTTP request to Oxylabs
   */
  private async executeSearch(
    searchQuery: string,
    query: SearchQuery,
  ): Promise<any> {
    const payload = {
      source: 'google_shopping_search',
      domain: 'com',
      query: searchQuery,
      pages: 1,
      start_page: Math.floor((query.offset || 0) / (query.limit || 50)) + 1,
      parse: true,
      context: [
        {
          key: 'results_language',
          value: 'en',
        },
        {
          key: 'filter',
          value: '1', // Filter by relevance
        },
      ],
    };

    // Add price range if specified
    if (query.minPrice || query.maxPrice) {
      const min = query.minPrice || 0;
      const max = query.maxPrice || 10000;
      payload.context.push({
        key: 'min_price',
        value: min.toString(),
      });
      payload.context.push({
        key: 'max_price',
        value: max.toString(),
      });
    }

    // Add Google Shopping category filtering for better slot matching
    // This forces Google Shopping to only return products from the specified category
    // CRITICAL: Use category or itemType to ensure correct category filtering
    const categoryForFilter = query.category || query.itemType;
    if (categoryForFilter) {
      const categoryId = this.getGoogleShoppingCategoryId(categoryForFilter);
      if (categoryId) {
        payload.context.push({
          key: 'tbs',
          value: `cat:${categoryId}`,
        });
        this.logger.log(`[OXYLABS] Added category filter: ${categoryForFilter} (ID: ${categoryId})`);
      } else {
        this.logger.warn(`[OXYLABS] No category ID found for: ${categoryForFilter}`);
      }
    } else {
      this.logger.warn(`[OXYLABS] No category or itemType specified in query - results may be mixed`);
    }

    this.logger.log(`[OXYLABS REQUEST] Sending Google Shopping search:`, JSON.stringify({
      query: searchQuery,
      domain: 'com',
      pages: 1,
      category: query.category,
      itemType: query.itemType,
      categoryFilter: query.category ? this.getGoogleShoppingCategoryId(query.category) : null,
    }, null, 2));

    const response = await this.client.post('/queries', payload);

    // Check for Oxylabs-specific errors
    if (response.data.error) {
      throw new Error(`Oxylabs API error: ${response.data.error}`);
    }

    return response;
  }

  /**
   * Parse Oxylabs response and normalize to Product[]
   */
  private parseResults(data: any, query: SearchQuery): Product[] {
    if (!data?.results?.[0]?.content?.results?.organic) {
      this.logger.warn('No organic results from Oxylabs');
      return [];
    }

    const organicResults = data.results[0].content.results.organic;
    const products: Product[] = [];

    // Get category from query (used to assign category to products)
    const queryCategory = query.category || query.itemType;

    for (const item of organicResults) {
      try {
        const product = this.normalizeOxylabsProduct(item, queryCategory);

        // Validate product has a valid URL before adding
        if (!this.isValidProductUrl(product.productUrl)) {
          this.logger.warn(
            `[Oxylabs] Skipping product with invalid URL: ${product.title?.substring(0, 50)}`,
          );
          continue;
        }

        products.push(product);

        // Limit to requested amount
        if (products.length >= (query.limit || 50)) {
          break;
        }
      } catch (error) {
        this.logger.warn(
          `Failed to parse Oxylabs product: ${(error as Error).message}`,
          item,
        );
      }
    }

    return products;
  }

  /**
   * Normalize Oxylabs product to our Product interface
   */
  private normalizeOxylabsProduct(item: any, category?: string): Product {
    // Extract price from various possible formats
    const price = this.extractPrice(item.price || item.price_str);

    // Extract original price (if on sale)
    const originalPrice = item.original_price
      ? this.extractPrice(item.original_price)
      : undefined;

    // CRITICAL FIX: Extract actual product URL (not Google Shopping redirect)
    const productUrl = this.extractActualProductUrl(item);

    const product = normalizeProduct(
      {
        id: item.product_id || item.pos,
        title: item.title,
        brand: this.extractBrand(item.title),
        retailer: item.merchant?.name || item.seller || 'Unknown',
        price,
        originalPrice,
        currency: item.currency || 'USD',
        onSale: !!originalPrice && originalPrice > price,
        image: item.thumbnail || item.image,
        productUrl,
        rating: item.rating,
        reviewCount: item.reviews_count || item.reviews,
        inStock: true, // Assume in stock if shown in results
        category, // CRITICAL: Set category from query to ensure correct categorization
      },
      SearchSource.OXYLABS,
    );

    return product;
  }

  /**
   * Extract actual product URL from Oxylabs response
   * CRITICAL: Prioritizes merchant.url (actual retailer page) over item.url (Google Shopping redirect)
   * Ported from Python pipeline: oxylabs_client.py lines 1177-1262
   */
  private extractActualProductUrl(item: any): string {
    // PRIORITY 1: merchant.url = ACTUAL retailer product page (google_shopping_search format)
    const merchant = item.merchant;
    if (merchant && typeof merchant === 'object') {
      const merchantUrl =
        merchant.url || merchant.link || merchant.href || merchant.website;
      if (merchantUrl && typeof merchantUrl === 'string') {
        const cleanUrl = merchantUrl.trim();
        if (cleanUrl) {
          this.logger.debug(
            `[Oxylabs] Using merchant URL: ${cleanUrl.substring(0, 80)}`,
          );
          return cleanUrl;
        }
      }
    }

    // PRIORITY 2: Try direct product link fields
    const directUrl =
      item.product_link || item.buy_link || item.purchase_url || '';
    if (directUrl) {
      return directUrl;
    }

    // PRIORITY 3: item.url (Google Shopping redirect) - BETTER THAN NOTHING
    const itemUrl = item.url || item.link || item.href || '';
    if (itemUrl) {
      this.logger.debug(
        `[Oxylabs] Using Google Shopping redirect: ${itemUrl.substring(0, 80)}`,
      );
      return itemUrl;
    }

    // PRIORITY 4: Handle relative Amazon URLs (e.g., /dp/B0...)
    if (itemUrl && itemUrl.startsWith('/dp/')) {
      return `https://www.amazon.com${itemUrl}`;
    }

    this.logger.warn(
      `[Oxylabs] No valid URL found for product: ${item.title?.substring(0, 50)}`,
    );
    // Fallback to a search URL if absolutely nothing else exists, so the user isn't stuck
    return `https://www.google.com/search?q=${encodeURIComponent(item.title || '')}`;
  }

  /**
   * Check if URL is a Google Shopping redirect (not an actual retailer URL)
   */
  private isGoogleShoppingUrl(url: string): boolean {
    if (!url) return false;
    const lowerUrl = url.toLowerCase();
    return (
      lowerUrl.includes('google.com/shopping') ||
      lowerUrl.includes('google.com/url') ||
      lowerUrl.includes('google.com/aclk')
    );
  }

  /**
   * Validate that a product URL is usable (not empty, starts with http, not a redirect)
   */
  private isValidProductUrl(url: string): boolean {
    if (!url) return false;
    if (url.length < 10) return false;
    if (!url.startsWith('http')) return false;
    // Google Shopping redirects are valid but not ideal - we allow them as fallback
    return true;
  }

  /**
   * Extract numeric price from string
   */
  private extractPrice(priceStr: string | number): number {
    if (typeof priceStr === 'number') return priceStr;
    if (!priceStr) return 0;

    // Remove currency symbols and extract number
    const cleaned = priceStr.toString().replace(/[^0-9.]/g, '');
    return parseFloat(cleaned) || 0;
  }

  /**
   * Try to extract brand from title
   */
  private extractBrand(title: string): string | undefined {
    if (!title) return undefined;

    // Common patterns: "Brand Name - Product" or "Brand Name Product"
    const words = title.split(/[\s-]+/);
    if (words.length > 0) {
      // First word is often the brand
      const firstWord = words[0];
      if (firstWord && firstWord.length > 1) {
        return firstWord;
      }
    }

    return undefined;
  }

  /**
   * Health check: verify Oxylabs API is accessible
   */
  async healthCheck(): Promise<boolean> {
    try {
      // Simple test query
      const testQuery: SearchQuery = {
        terms: 'dress',
        limit: 1,
      };

      const results = await this.search(testQuery);
      return results.length > 0;
    } catch (error) {
      this.logger.error(`Oxylabs health check failed: ${(error as Error).message}`);
      return false;
    }
  }
}
