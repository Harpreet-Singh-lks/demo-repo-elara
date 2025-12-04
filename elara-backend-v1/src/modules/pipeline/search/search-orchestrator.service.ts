import { Injectable, Logger, Optional, Inject, forwardRef } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Product, SearchResult, SearchSource } from './dto/product.dto';
import { SearchQuery } from './dto/search-query.dto';
import { ISearchSource } from './sources/search-source.interface';
import { ProductRankerService } from './ranking/product-ranker.service';
import { CircuitBreakerService } from '../infrastructure/resilience/circuit-breaker.service';
import { SearchCacheService } from '../infrastructure/cache/search-cache.service';
import { ProductRepository } from '../products/infrastructure/persistence/product.repository';

/**
 * Search Orchestrator Service
 *
 * The heart of the search infrastructure. Coordinates multiple search sources
 * with intelligent fallback chains, parallel execution, and caching.
 *
 * Key Features:
 * - Parallel multi-source search (3-5x faster than sequential)
 * - Circuit breaker per source (prevent cascade failures)
 * - Smart fallback chains (Oxylabs → ShopStyle → Scrapers)
 * - Result aggregation and deduplication
 * - ML-based ranking with optional LLM reranking
 * - Multi-level caching
 * - Graceful degradation (always return something)
 *
 * Performance Targets:
 * - P50 latency: < 3s
 * - P99 latency: < 10s
 * - Success rate: > 95%
 */
@Injectable()
export class SearchOrchestratorService {
  private readonly logger = new Logger(SearchOrchestratorService.name);
  private searchSources: ISearchSource[] = [];

  constructor(
    private config: ConfigService,
    private ranker: ProductRankerService,
    private circuitBreaker: CircuitBreakerService,
    private searchCache: SearchCacheService,
    @Optional() @Inject(forwardRef(() => ProductRepository))
    private productRepository?: ProductRepository,
  ) { }

  /**
   * Register a search source
   */
  registerSource(source: ISearchSource): void {
    if (source.enabled) {
      this.searchSources.push(source);
      this.logger.log(`Registered search source: ${source.name} (priority: ${source.priority})`);
    } else {
      this.logger.warn(`Search source disabled: ${source.name}`);
    }
  }

  /**
   * Execute search across all sources with intelligent orchestration
   */
  async search(
    query: SearchQuery,
    userContext?: any,
  ): Promise<SearchResult> {
    const startTime = Date.now();

    // CRITICAL: Create a DEEP defensive copy of the query IMMEDIATELY to prevent mutation
    // Use JSON.parse/stringify for a true deep copy to prevent any reference sharing
    // This ensures that even if the query object is shared across parallel searches,
    // each search gets its own completely isolated copy
    const queryCopy: SearchQuery = JSON.parse(JSON.stringify(query));
    
    // Ensure strings are properly copied (not just references)
    if (query.terms) queryCopy.terms = String(query.terms);
    if (query.category) queryCopy.category = String(query.category);
    if (query.itemType) queryCopy.itemType = String(query.itemType);
    if (query.gender) queryCopy.gender = query.gender;
    if (query.occasion) queryCopy.occasion = query.occasion;
    if (query.style) queryCopy.style = String(query.style);

    // TESTING: Bypass cache to get fresh results every time
    const BYPASS_CACHE = true; // Set to false to re-enable caching

    try {
      // Step 1: Check cache first (BYPASSED FOR TESTING)
      if (!BYPASS_CACHE) {
        const cached = await this.searchCache.getCachedResults(queryCopy);
        if (cached) {
          this.logger.log(`Cache hit for query: "${queryCopy.terms}"`);
          return {
            products: cached.results.slice(0, queryCopy.limit || 50),
            totalFound: cached.results.length,
            page: 1,
            perPage: queryCopy.limit || 50,
            sources: cached.sources.map((s) => s as SearchSource),
            timing: {
              total: Date.now() - startTime,
              bySource: { cache: 0 },
            },
            metadata: {
              query: queryCopy.terms,
              filters: queryCopy,
              cacheHit: true,
            },
          };
        }
      } else {
        this.logger.warn(`⚠️ CACHE BYPASSED FOR TESTING - Fresh search every time`);
      }

      // Step 2: Execute parallel search across sources (use queryCopy)
      const products = await this.parallelSearch(queryCopy);

      if (products.length === 0) {
        this.logger.warn(`No products found for query: "${queryCopy.terms}"`);
      }

      // Step 3: Apply all filters in correct order (matches Python pipeline)
      // Order: Gender → Price → URL Type → Quality/Availability → Dedup
      const filtered = this.ranker.applyAllFilters(products, queryCopy);

      // Step 4: Rank products
      const ranked = await this.ranker.rankProducts(
        filtered,
        queryCopy,
        userContext,
      );

      // Step 5: Apply diversity
      const diversified = this.ranker.diversifyResults(ranked);

      // Step 6: Limit to requested amount
      const limited = diversified.slice(0, queryCopy.limit || 50);

      // Step 7: Cache results
      const sourcesUsed = [
        ...new Set(products.map((p) => p.source)),
      ] as string[];
      await this.searchCache.cacheResults(queryCopy, limited, sourcesUsed);

      // Step 8: Persist products to database (async, non-blocking)
      this.persistProducts(limited);

      // Build result
      const totalTime = Date.now() - startTime;
      const result: SearchResult = {
        products: limited,
        totalFound: diversified.length,
        page: Math.floor((queryCopy.offset || 0) / (queryCopy.limit || 50)) + 1,
        perPage: queryCopy.limit || 50,
        sources: sourcesUsed as SearchSource[],
        timing: {
          total: totalTime,
          bySource: this.calculateSourceTimings(products),
        },
        metadata: {
          query: queryCopy.terms,
          filters: queryCopy,
          cacheHit: false,
        },
      };

      this.logger.log(
        `Search completed: ${result.products.length} products in ${totalTime}ms (sources: ${sourcesUsed.join(', ')})`,
      );

      return result;
    } catch (error) {
      this.logger.error(`Search orchestration failed: ${(error as Error).message}`, (error as Error).stack);

      // Return empty result (graceful degradation)
      return {
        products: [],
        totalFound: 0,
        page: 1,
        perPage: query.limit || 50,
        sources: [],
        timing: {
          total: Date.now() - startTime,
          bySource: {},
        },
        metadata: {
          query: query.terms,
          filters: query,
          cacheHit: false,
        },
      };
    }
  }

  /**
   * Execute search across all sources in parallel
   */
  private async parallelSearch(query: SearchQuery): Promise<Product[]> {
    // Sort sources by priority (descending)
    const sortedSources = [...this.searchSources].sort(
      (a, b) => b.priority - a.priority,
    );

    // Strategy: Try high-priority sources in parallel first
    // If they fail or return < 20 products, try fallback sources

    const primarySources = sortedSources.filter((s) => s.priority >= 80);
    const fallbackSources = sortedSources.filter((s) => s.priority < 80);

    this.logger.debug(
      `Primary sources: ${primarySources.map((s) => s.name).join(', ')}`,
    );
    this.logger.debug(
      `Fallback sources: ${fallbackSources.map((s) => s.name).join(', ')}`,
    );

    // Try primary sources first (in parallel)
    const primaryResults = await this.executeSearchSources(primarySources, query);

    // If we have enough results, return
    if (primaryResults.length >= 20) {
      this.logger.debug(`Got ${primaryResults.length} products from primary sources`);
      return primaryResults;
    }

    // Otherwise, try fallback sources too
    this.logger.debug(
      `Only ${primaryResults.length} products from primary, trying fallbacks`,
    );
    const fallbackResults = await this.executeSearchSources(fallbackSources, query);

    // Combine and return
    const allResults = [...primaryResults, ...fallbackResults];
    this.logger.debug(`Total products from all sources: ${allResults.length}`);

    return allResults;
  }

  /**
   * Execute search across multiple sources sequentially
   * CRITICAL: Sequential execution prevents race conditions and query mutation issues
   */
  private async executeSearchSources(
    sources: ISearchSource[],
    query: SearchQuery,
  ): Promise<Product[]> {
    if (sources.length === 0) return [];

    const allProducts: Product[] = [];

    // Execute sequentially to avoid any race conditions
    for (const source of sources) {
      try {
        // Create fresh query for each source
        const queryCopy: SearchQuery = {
          terms: String(query.terms || ''),
          category: query.category ? String(query.category) : undefined,
          itemType: query.itemType ? String(query.itemType) : undefined,
          gender: query.gender,
          occasion: query.occasion ? String(query.occasion) : undefined,
          style: query.style ? String(query.style) : undefined,
          color: query.color ? [...query.color] : undefined,
          size: query.size ? [...query.size] : undefined,
          fit: query.fit ? String(query.fit) : undefined,
          brands: query.brands ? [...query.brands] : undefined,
          minPrice: query.minPrice,
          maxPrice: query.maxPrice,
          material: query.material ? [...query.material] : undefined,
          pattern: query.pattern ? String(query.pattern) : undefined,
          sustainable: query.sustainable,
          limit: query.limit,
          offset: query.offset,
          userId: query.userId ? String(query.userId) : undefined,
          sessionId: query.sessionId ? String(query.sessionId) : undefined,
          timestamp: new Date(),
        };

        this.logger.debug(
          `[ORCHESTRATOR] Sequential search for ${source.name}:`,
          JSON.stringify({ 
            terms: queryCopy.terms, 
            category: queryCopy.category,
            itemType: queryCopy.itemType,
          })
        );

        const products = await this.searchWithCircuitBreaker(source, queryCopy);
        allProducts.push(...products);
      } catch (error) {
        this.logger.warn(
          `Source ${source.name} failed: ${(error as Error).message}`,
        );
      }
    }

    return allProducts;
  }

  /**
   * Search a single source with circuit breaker protection
   * Uses individual timeouts per source (matches Python pipeline)
   */
  private async searchWithCircuitBreaker(
    source: ISearchSource,
    query: SearchQuery,
  ): Promise<Product[]> {
    // Use source-specific timeout if defined, otherwise fall back to global
    // Individual timeouts (from Python): DB=4s, ASOS=15s, SearchAPI=30s, Oxylabs=60s
    const defaultTimeout = this.config.get<number>('SEARCH_TIMEOUT_MS') || 30000;
    const timeout = source.timeout || defaultTimeout;

    this.logger.debug(`Searching ${source.name} with ${timeout}ms timeout`);

    // CRITICAL: Log the query we received
    this.logger.debug(`[ORCHESTRATOR] searchWithCircuitBreaker received query for ${source.name}:`, JSON.stringify({
      terms: query.terms,
      category: query.category,
      itemType: query.itemType,
    }));

    // CRITICAL: Create a DEEP copy of the query BEFORE creating the closure
    // This prevents the closure from capturing a reference to a mutable query object
    // The closure will capture the copied query, ensuring it doesn't see mutations
    // Use manual copying instead of JSON.parse/stringify to handle Date objects correctly
    const queryForClosure: SearchQuery = {
      terms: String(query.terms || ''),
      category: query.category ? String(query.category) : undefined,
      itemType: query.itemType ? String(query.itemType) : undefined,
      gender: query.gender,
      occasion: query.occasion ? String(query.occasion) : undefined,
      style: query.style ? String(query.style) : undefined,
      color: query.color ? [...query.color] : undefined, // Copy array
      size: query.size ? [...query.size] : undefined, // Copy array
      fit: query.fit ? String(query.fit) : undefined,
      brands: query.brands ? [...query.brands] : undefined, // Copy array
      minPrice: query.minPrice,
      maxPrice: query.maxPrice,
      material: query.material ? [...query.material] : undefined, // Copy array
      pattern: query.pattern ? String(query.pattern) : undefined,
      sustainable: query.sustainable,
      limit: query.limit,
      offset: query.offset,
      userId: query.userId ? String(query.userId) : undefined,
      sessionId: query.sessionId ? String(query.sessionId) : undefined,
      timestamp: query.timestamp ? new Date(query.timestamp) : undefined,
    };
    
    // Freeze arrays to prevent mutations
    if (queryForClosure.color) Object.freeze(queryForClosure.color);
    if (queryForClosure.size) Object.freeze(queryForClosure.size);
    if (queryForClosure.brands) Object.freeze(queryForClosure.brands);
    if (queryForClosure.material) Object.freeze(queryForClosure.material);

    // CRITICAL: Log the query copy we're about to pass
    this.logger.debug(`[ORCHESTRATOR] About to pass queryForClosure to ${source.name}:`, JSON.stringify({
      terms: queryForClosure.terms,
      category: queryForClosure.category,
      itemType: queryForClosure.itemType,
    }));

    // CRITICAL: Freeze the query to detect any mutations
    Object.freeze(queryForClosure);

    // CRITICAL: Capture ALL values as primitives BEFORE creating the closure
    // This ensures the closure has its own copy of values, not references to the object
    const capturedTerms = String(queryForClosure.terms || '');
    const capturedCategory = queryForClosure.category ? String(queryForClosure.category) : undefined;
    const capturedItemType = queryForClosure.itemType ? String(queryForClosure.itemType) : undefined;
    const capturedGender = queryForClosure.gender;
    const capturedOccasion = queryForClosure.occasion ? String(queryForClosure.occasion) : undefined;
    const capturedStyle = queryForClosure.style ? String(queryForClosure.style) : undefined;
    const capturedColor = queryForClosure.color ? [...queryForClosure.color] : undefined;
    const capturedSize = queryForClosure.size ? [...queryForClosure.size] : undefined;
    const capturedFit = queryForClosure.fit ? String(queryForClosure.fit) : undefined;
    const capturedBrands = queryForClosure.brands ? [...queryForClosure.brands] : undefined;
    const capturedMinPrice = queryForClosure.minPrice;
    const capturedMaxPrice = queryForClosure.maxPrice;
    const capturedMaterial = queryForClosure.material ? [...queryForClosure.material] : undefined;
    const capturedPattern = queryForClosure.pattern ? String(queryForClosure.pattern) : undefined;
    const capturedSustainable = queryForClosure.sustainable;
    const capturedLimit = queryForClosure.limit;
    const capturedOffset = queryForClosure.offset;
    const capturedUserId = queryForClosure.userId ? String(queryForClosure.userId) : undefined;
    const capturedSessionId = queryForClosure.sessionId ? String(queryForClosure.sessionId) : undefined;
    const capturedTimestamp = queryForClosure.timestamp ? new Date(queryForClosure.timestamp) : undefined;

    // Freeze captured arrays
    if (capturedColor) Object.freeze(capturedColor);
    if (capturedSize) Object.freeze(capturedSize);
    if (capturedBrands) Object.freeze(capturedBrands);
    if (capturedMaterial) Object.freeze(capturedMaterial);

    return this.circuitBreaker.execute(
      `search-${source.name}`,
      async () => {
        // CRITICAL: Create query from CAPTURED primitives, not from queryForClosure object
        // This ensures we use values captured at closure creation time, not current object state
        const freshQuery: SearchQuery = {
          terms: capturedTerms,
          category: capturedCategory,
          itemType: capturedItemType,
          gender: capturedGender,
          occasion: capturedOccasion,
          style: capturedStyle,
          color: capturedColor,
          size: capturedSize,
          fit: capturedFit,
          brands: capturedBrands,
          minPrice: capturedMinPrice,
          maxPrice: capturedMaxPrice,
          material: capturedMaterial,
          pattern: capturedPattern,
          sustainable: capturedSustainable,
          limit: capturedLimit,
          offset: capturedOffset,
          userId: capturedUserId,
          sessionId: capturedSessionId,
          timestamp: capturedTimestamp,
        };

        // Freeze arrays to prevent mutations
        if (freshQuery.color) Object.freeze(freshQuery.color);
        if (freshQuery.size) Object.freeze(freshQuery.size);
        if (freshQuery.brands) Object.freeze(freshQuery.brands);
        if (freshQuery.material) Object.freeze(freshQuery.material);

        // Freeze the entire query object
        Object.freeze(freshQuery);

        this.logger.debug(
          `[ORCHESTRATOR] Fresh copy inside closure for ${source.name}:`,
          JSON.stringify({ 
            terms: freshQuery.terms, 
            category: freshQuery.category,
            itemType: freshQuery.itemType,
          })
        );
        
        // Execute search with individual timeout using the fresh query copy
        return this.withTimeout(source.search(freshQuery), timeout);
      },
      async () => {
        // Fallback: return empty array
        this.logger.warn(`Circuit breaker open for ${source.name}, using fallback`);
        return [];
      },
      {
        timeout,
        errorThresholdPercentage: 50, // Open after 50% failures
        resetTimeout: 30000, // Try again after 30s
      },
    );
  }

  /**
   * Wrap promise with timeout
   */
  private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return Promise.race([
      promise,
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error(`Timeout after ${timeoutMs}ms`)),
          timeoutMs,
        ),
      ),
    ]);
  }

  /**
   * Calculate timing breakdown by source
   */
  private calculateSourceTimings(
    products: Product[],
  ): Record<string, number> {
    const timings: Record<string, number> = {};

    // Group products by source
    const bySource = new Map<string, Product[]>();
    for (const product of products) {
      const source = product.source;
      if (!bySource.has(source)) {
        bySource.set(source, []);
      }
      bySource.get(source)!.push(product);
    }

    // Get stats from each source
    for (const source of this.searchSources) {
      const stats = source.getStats();
      timings[source.name] = stats.averageLatency;
    }

    return timings;
  }

  /**
   * Get health status of all search sources
   */
  async getHealthStatus(): Promise<Record<string, boolean>> {
    const status: Record<string, boolean> = {};

    const promises = this.searchSources.map(async (source) => {
      try {
        const healthy = await source.healthCheck();
        status[source.name] = healthy;
      } catch {
        status[source.name] = false;
      }
    });

    await Promise.all(promises);

    return status;
  }

  /**
   * Get statistics for all search sources
   */
  getStatistics() {
    return this.searchSources.map((source) => source.getStats());
  }

  /**
   * Get circuit breaker stats
   */
  getCircuitBreakerStats() {
    return this.searchSources.map((source) => ({
      source: source.name,
      circuitBreaker: this.circuitBreaker.getStats(`search-${source.name}`),
    }));
  }

  /**
   * Persist products to database (non-blocking background operation)
   * Deduplicates automatically based on source + sourceId
   */
  private persistProducts(products: Product[]): void {
    if (!this.productRepository || products.length === 0) {
      return;
    }

    // Fire and forget - don't await to avoid blocking search response
    this.productRepository
      .saveMany(products)
      .then((result) => {
        this.logger.log(
          `Persisted ${result.saved} new, ${result.updated} updated products to database`,
        );
      })
      .catch((error: Error) => {
        // Log but don't fail the search
        this.logger.error(
          `Failed to persist products to database: ${error.message}`,
          error.stack,
        );
      });
  }

  /**
   * Set product repository (for late binding when module loads)
   */
  setProductRepository(repository: ProductRepository): void {
    this.productRepository = repository;
    this.logger.log('ProductRepository connected to SearchOrchestrator');
  }
}
