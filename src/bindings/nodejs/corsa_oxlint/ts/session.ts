import { readFileSync, statSync } from "node:fs";

import {
  type ContentMapperDefinition,
  type EncodedSourceFile,
  type ProjectResponse,
  CorsaApiClient,
  CorsaSpanMap,
  SpanMap,
  contentMappersFromConfig,
} from "@corsa-bind/napi";

import type {
  CorsaCallSignatureFacts,
  CorsaIndexInfo,
  CorsaJsDocTagInfo,
  CorsaNode,
  CorsaSignature,
  CorsaSymbol,
  CorsaType,
  CorsaTypePredicate,
} from "./types";
import type { ResolvedProjectConfig, ResolvedRuntimeOptions } from "./types";

type FileCache = {
  mtimeMs: number;
  lintSourceText?: string;
  sourceText?: string;
  projectId: string;
  typeByPosition: Map<number, CorsaType | undefined>;
  typeBySourceRange: Map<string, CorsaType | undefined>;
  symbolByPosition: Map<number, CorsaSymbol | undefined>;
  /** `undefined` until resolved, `null` once known not to be content mapped. */
  contentMapping?: ContentMapping | null;
};

/** Content mapper state the session resolved for one file. */
export type ContentMapping = {
  /** `name@version` identity of the mapper that produced the virtual text. */
  readonly contentMapper: string;
  /** Filename whose extension decided how the virtual text was parsed. */
  readonly virtualFileName: string;
  /** Virtual TypeScript the checker sees for this file. */
  readonly virtualText: string;
  /** Mapping between authored and virtual positions. */
  readonly spanMap: CorsaSpanMap;
};

type PreparedFileState = {
  mtimeMs: number;
  lintSourceText?: string;
  sourceText?: string;
};

type SourceSlice = {
  node: CorsaNode;
};

type SourceRange = {
  start: number;
  end: number;
};

type TypeLookup = {
  fileName: string;
  position: number;
  /** Project that owns the file the type handle came from. */
  projectId?: string;
  sourceText?: string;
  symbolSearchRange?: SourceRange;
};

const typeFlags = {
  object: 1 << 20,
  index: 1 << 21,
  templateLiteral: 1 << 22,
  stringMapping: 1 << 23,
  substitution: 1 << 24,
  indexedAccess: 1 << 25,
  conditional: 1 << 26,
  union: 1 << 27,
  intersection: 1 << 28,
} as const;

const objectFlags = {
  classOrInterface: (1 << 0) | (1 << 1),
  reference: 1 << 2,
  mapped: 1 << 5,
} as const;

const symbolFlags = {
  /** `SymbolFlags.TypeLiteral` — the checker's anonymous `__type` symbol. */
  typeLiteral: 1 << 11,
} as const;

export class CorsaProjectSession {
  #client?: CorsaApiClient;
  #config?: { options: unknown; fileNames: string[] };
  #snapshot?: string;
  #projects: ProjectResponse[] = [];
  #files = new Map<string, FileCache>();
  #symbolsById = new Map<string, CorsaSymbol>();
  #symbolsByTypeId = new Map<string, CorsaSymbol | null>();
  #symbolTypeById = new Map<string, string>();
  #nodesById = new Map<string, CorsaNode>();
  #baseTypesById = new Map<string, readonly CorsaType[]>();
  #implementedTypesById = new Map<string, readonly CorsaType[]>();
  #ownImplementedTypesById = new Map<string, readonly CorsaType[]>();
  #typeLookupById = new Map<string, TypeLookup>();
  #typeSourceById = new Map<string, SourceSlice>();
  #typeDeclarationFileById = new Map<string, string>();
  #classDeclarationByTypeId = new Map<string, CorsaNode>();
  #symbolSearchRangeByTypeId = new Map<string, SourceRange>();
  #sourceLengthByPath = new Map<string, number>();
  #typeTextById = new Map<string, string>();
  #jsDocTagsBySymbolId = new Map<string, readonly CorsaJsDocTagInfo[]>();
  #statByPath = new Map<string, { mtimeMs: number; at: number }>();
  #crossFileSourceTextByPath = new Map<string, string | undefined>();
  #lastRefreshMs = 0;
  #snapshotHasIssuedHandles = false;
  #supportsOverlayChanges?: boolean;
  #fatalTransportError?: Error;
  #mapperExtensions?: readonly string[];

  constructor(
    readonly project: ResolvedProjectConfig,
    readonly runtime: ResolvedRuntimeOptions,
  ) {}

  close(): void {
    if (this.#snapshot) {
      this.tryReleaseHandle(this.#snapshot);
      this.#snapshot = undefined;
    }
    this.tryCloseClient();
    this.#client = undefined;
    this.#supportsOverlayChanges = undefined;
    this.#files.clear();
    this.clearHandleCaches();
    this.#typeTextById.clear();
  }

  getCompilerOptions(): unknown {
    return this.withTransportRecovery(() => this.config().options, "reading compiler options");
  }

  getRootFileNames(): readonly string[] {
    return this.withTransportRecovery(() => this.config().fileNames, "reading root file names");
  }

  getTypeAtPosition(
    fileName: string,
    position: number,
    sourceText?: string,
  ): CorsaType | undefined {
    return this.withTransportRecovery(
      () => this.getTypeAtPositionUnchecked(fileName, position, sourceText),
      "looking up a type",
    );
  }

  private getTypeAtPositionUnchecked(
    fileName: string,
    position: number,
    sourceText?: string,
  ): CorsaType | undefined {
    const state = this.fileState(fileName, sourceText);
    if (!state.typeByPosition.has(position)) {
      const checkerPosition = this.checkerPosition(fileName, state, position);
      state.typeByPosition.set(
        position,
        checkerPosition === undefined
          ? undefined
          : (this.client().getTypeAtPosition(
              this.#snapshot!,
              state.projectId,
              fileName,
              checkerPosition,
            ) as CorsaType | undefined),
      );
    }
    const type = this.rememberType(state.typeByPosition.get(position));
    if (type) {
      this.#typeLookupById.set(type.id, {
        fileName,
        position,
        projectId: state.projectId,
        sourceText,
      });
    }
    return type;
  }

  getTypeAtSourceRange(
    fileName: string,
    start: number,
    end: number,
    sourceText: string | undefined,
    kind: string | undefined,
  ): CorsaType | undefined {
    return this.withTransportRecovery(
      () => this.getTypeAtSourceRangeUnchecked(fileName, start, end, sourceText, kind),
      "looking up a type",
    );
  }

  private getTypeAtSourceRangeUnchecked(
    fileName: string,
    start: number,
    end: number,
    sourceText: string | undefined,
    kind: string | undefined,
  ): CorsaType | undefined {
    if (!sourceText || end <= start) {
      return this.getTypeAtPositionUnchecked(fileName, start, sourceText);
    }
    const state = this.fileState(fileName, sourceText);
    if (this.contentMappingFor(fileName, state)) {
      // The range hints disambiguate against the file's text, which for a
      // mapped file is the mapper's virtual TypeScript rather than what the
      // linter is holding. Fall back to the position lookup, which is mapped.
      return this.getTypeAtPositionUnchecked(fileName, start, sourceText);
    }
    const key = `${start}:${end}:${kind ?? ""}`;
    if (!state.typeBySourceRange.has(key)) {
      state.typeBySourceRange.set(
        key,
        this.client().getTypeAtSourceRange(
          this.#snapshot!,
          state.projectId,
          fileName,
          start,
          end,
          sourceText,
          kind,
        ) as CorsaType | undefined,
      );
    }
    const type = this.rememberType(state.typeBySourceRange.get(key));
    if (type) {
      this.#typeLookupById.set(type.id, {
        fileName,
        position: start,
        projectId: state.projectId,
        sourceText,
      });
      if (kind !== "Identifier") {
        this.rememberTypeSourceRange(type, fileName, start, end, sourceText);
      }
    }
    return type;
  }

  getSymbolAtPosition(
    fileName: string,
    position: number,
    sourceText?: string,
  ): CorsaSymbol | undefined {
    return this.withTransportRecovery(
      () => this.getSymbolAtPositionUnchecked(fileName, position, sourceText),
      "looking up a symbol",
    );
  }

  private getSymbolAtPositionUnchecked(
    fileName: string,
    position: number,
    sourceText?: string,
  ): CorsaSymbol | undefined {
    const state = this.fileState(fileName, sourceText);
    if (!state.symbolByPosition.has(position)) {
      const checkerPosition = this.checkerPosition(fileName, state, position);
      state.symbolByPosition.set(
        position,
        checkerPosition === undefined
          ? undefined
          : (this.client().getSymbolAtPosition(
              this.#snapshot!,
              state.projectId,
              fileName,
              checkerPosition,
            ) as CorsaSymbol | undefined),
      );
    }
    return this.rememberSymbol(state.symbolByPosition.get(position));
  }

  getSymbol(symbol: string | CorsaSymbol): CorsaSymbol | undefined {
    return this.withTransportRecovery(() => this.getSymbolUnchecked(symbol), "looking up a symbol");
  }

  private getSymbolUnchecked(symbol: string | CorsaSymbol): CorsaSymbol | undefined {
    if (typeof symbol !== "string") {
      return this.rememberSymbol(symbol);
    }
    const cached = this.#symbolsById.get(symbol);
    if (cached) {
      return cached;
    }
    const typeId = this.#symbolTypeById.get(symbol);
    if (!typeId || !this.#snapshot) {
      return undefined;
    }
    const resolved = this.getSymbolOfTypeById(typeId);
    return resolved?.id === symbol ? resolved : undefined;
  }

  getSymbolOfType(type: CorsaType): CorsaSymbol | undefined {
    return this.withTransportRecovery(
      () => this.getSymbolOfTypeUnchecked(type),
      "looking up a symbol",
    );
  }

  private getSymbolOfTypeUnchecked(type: CorsaType): CorsaSymbol | undefined {
    const cached = this.#symbolsByTypeId.get(type.id);
    if (cached !== undefined) {
      return cached ?? undefined;
    }
    if (type.symbol) {
      const symbol = this.getSymbol(type.symbol);
      if (isUsableSymbol(symbol) && !isAnonymousTypeLiteralSymbol(symbol)) {
        this.recoverDeclarationPositionsForSymbol(type, symbol);
        this.#symbolsByTypeId.set(type.id, symbol);
        return symbol;
      }
      // The checker names an anonymous type `__type`, which tells a rule
      // nothing. A mapped utility type like `Readonly<Dog>` still carries the
      // alias the source actually wrote, so prefer that.
      const alias = this.aliasSymbol(type);
      if (alias) {
        this.#symbolsByTypeId.set(type.id, alias);
        return alias;
      }
      if (isUsableSymbol(symbol)) {
        this.recoverDeclarationPositionsForSymbol(type, symbol);
        this.#symbolsByTypeId.set(type.id, symbol);
        return symbol;
      }
    }
    const symbol = this.getSymbolOfTypeById(type.id);
    if (symbol) {
      this.recoverDeclarationPositionsForSymbol(type, symbol);
      this.#symbolsByTypeId.set(type.id, symbol);
      return symbol;
    }
    const lookupSymbol = this.getSymbolOfTypeAtLookup(type);
    if (lookupSymbol) {
      this.#symbolsByTypeId.set(type.id, lookupSymbol);
      return lookupSymbol;
    }
    this.#symbolsByTypeId.set(type.id, null);
    return undefined;
  }

  /**
   * Asks the checker whether `source` is assignable to `target`, through the
   * upstream `isTypeAssignableTo` endpoint. Returns undefined when either
   * handle cannot be resolved.
   */
  isTypeAssignableTo(source: CorsaType, target: CorsaType): boolean | undefined {
    return this.withTransportRecovery(() => {
      if (!this.#snapshot || !source.id || !target.id) {
        return undefined;
      }
      try {
        const result = this.client().callJson<boolean | null>("isTypeAssignableTo", {
          snapshot: this.#snapshot,
          project: this.projectIdForType(source),
          source: source.id,
          target: target.id,
        });
        return typeof result === "boolean" ? result : undefined;
      } catch (error) {
        if (isMissingTypeHandleError(error)) {
          return undefined;
        }
        throw error;
      }
    }, "checking type assignability");
  }

  /**
   * Returns the JSDoc tags attached to a symbol, straight from the checker's
   * `getJsDocTags` endpoint. Results are cached per symbol handle for the
   * lifetime of the current snapshot.
   */
  getJsDocTags(symbol: CorsaSymbol): readonly CorsaJsDocTagInfo[] {
    return (
      this.withTransportRecovery(() => this.getJsDocTagsUnchecked(symbol), "reading JSDoc tags") ??
      []
    );
  }

  private getJsDocTagsUnchecked(symbol: CorsaSymbol): readonly CorsaJsDocTagInfo[] {
    if (!this.#snapshot) {
      return [];
    }
    const cached = this.#jsDocTagsBySymbolId.get(symbol.id);
    if (cached) {
      return cached;
    }
    let tags: readonly CorsaJsDocTagInfo[];
    try {
      tags =
        this.client().callJson<readonly CorsaJsDocTagInfo[] | null>("getJsDocTags", {
          snapshot: this.#snapshot,
          project: this.projectId(),
          symbol: symbol.id,
        }) ?? [];
    } catch (error) {
      // A stale or foreign-project symbol handle means "no tag data", not a
      // lint failure; anything else keeps propagating.
      if (!isMissingTypeHandleError(error)) {
        throw error;
      }
      tags = [];
    }
    this.#jsDocTagsBySymbolId.set(symbol.id, tags);
    return tags;
  }

  /**
   * Runs the source-position lookup for a natively resolved symbol whose
   * declaration handles are compact TypeScript 7 handles without offsets.
   *
   * When the native `getSymbolOfType` lookup succeeds, the position-recovery
   * path in `getSymbolOfTypeAtLookup` no longer runs, yet it is what records
   * the class-declaration range and namespace search scope that disambiguate
   * same-named declarations. The native symbol stays the source of truth;
   * this only restores those positional caches.
   */
  private recoverDeclarationPositionsForSymbol(type: CorsaType, symbol: CorsaSymbol): void {
    if (this.#classDeclarationByTypeId.has(type.id)) {
      return;
    }
    const declarations = [symbol.valueDeclaration, ...(symbol.declarations ?? [])].filter(
      (handle): handle is string => handle !== undefined,
    );
    if (declarations.length === 0 || !declarations.every(isPositionlessNodeHandle)) {
      return;
    }
    if (!this.#typeLookupById.has(type.id)) {
      return;
    }
    this.getSymbolOfTypeAtLookup(type);
  }

  private getSymbolOfTypeAtLookup(type: CorsaType): CorsaSymbol | undefined {
    const lookup = this.#typeLookupById.get(type.id);
    if (!lookup) {
      return undefined;
    }
    const symbol = this.getSymbolAtPosition(lookup.fileName, lookup.position, lookup.sourceText);
    const texts = [...this.typeTexts(type)];
    if (isUsableSymbol(symbol)) {
      if (texts.some((text) => text.trim() === symbol.name)) {
        return symbol;
      }
    }
    const sourceText = lookup.sourceText ?? this.sourceTextForPath(lookup.fileName);
    let typeSymbolName = typeSymbolNameFromTexts(texts);
    if (isUsableSymbol(symbol) && sourceText && typeSymbolName) {
      const typeSymbol = this.getNearbyTypeSymbol(type, lookup, sourceText, typeSymbolName, texts);
      if (typeSymbol) {
        return typeSymbol;
      }
    }
    if (isUsableSymbol(symbol)) {
      try {
        const rendered = this.typeToString(type);
        if (!texts.includes(rendered)) {
          texts.unshift(rendered);
        }
      } catch {
        // A stale handle may still have cached texts or a usable lookup symbol.
      }
      if (texts.some((text) => text.trim() === symbol.name)) {
        return symbol;
      }
      typeSymbolName = typeSymbolNameFromTexts(texts);
    }
    if (isUsableSymbol(symbol) && sourceText && typeSymbolName) {
      return this.getNearbyTypeSymbol(type, lookup, sourceText, typeSymbolName, texts);
    }
    return undefined;
  }

  private getNearbyTypeSymbol(
    type: CorsaType,
    lookup: TypeLookup,
    sourceText: string,
    typeSymbolName: string,
    texts: readonly string[],
  ): CorsaSymbol | undefined {
    if (lookup.symbolSearchRange) {
      return this.findMatchingTypeSymbol(
        type,
        lookup,
        sourceText,
        typeSymbolName,
        lookup.symbolSearchRange.start,
        lookup.symbolSearchRange.end,
      );
    }
    const nearbySymbol = this.findMatchingTypeSymbol(
      type,
      lookup,
      sourceText,
      typeSymbolName,
      lookup.position,
      lookup.position + 512,
    );
    if (nearbySymbol) {
      return nearbySymbol;
    }
    for (const qualifiedName of qualifiedTypeNamesFromTexts(texts, typeSymbolName)) {
      const qualifiedSymbol = this.findQualifiedTypeSymbol(
        type,
        lookup,
        sourceText,
        qualifiedName,
        typeSymbolName,
      );
      if (qualifiedSymbol) {
        return qualifiedSymbol;
      }
    }
    return this.findUniqueTypeSymbol(type, lookup, sourceText, typeSymbolName);
  }

  /**
   * Anchors a qualified type text such as `Second.Base` on its qualifier, so a
   * same-named declaration under a different container cannot win the lookup.
   */
  private findQualifiedTypeSymbol(
    type: CorsaType,
    lookup: TypeLookup,
    sourceText: string,
    qualifiedName: string,
    typeSymbolName: string,
  ): CorsaSymbol | undefined {
    const qualifiers = qualifiedName.slice(0, -(typeSymbolName.length + 1)).split(".");
    const qualifier = qualifiers[qualifiers.length - 1];
    const containerRange = qualifier ? namespaceRangeByName(sourceText, qualifier) : undefined;
    if (containerRange) {
      const declarationSymbol = this.findMatchingTypeSymbol(
        type,
        lookup,
        sourceText,
        typeSymbolName,
        containerRange.start,
        containerRange.end,
      );
      if (declarationSymbol) {
        return declarationSymbol;
      }
    }
    let offset = 0;
    while (offset < sourceText.length) {
      const start = sourceText.indexOf(qualifiedName, offset);
      if (start < 0) {
        return undefined;
      }
      const before = start > 0 ? sourceText[start - 1] : undefined;
      const after = sourceText[start + qualifiedName.length];
      // A leading `.` means the qualifier itself is nested under another
      // container, so this occurrence names a different type.
      if (before !== "." && !isIdentifierPart(before) && !isIdentifierPart(after)) {
        const symbol = this.getMatchingSymbolAtPosition(
          type,
          lookup,
          sourceText,
          typeSymbolName,
          start + qualifiedName.length - typeSymbolName.length,
        );
        if (symbol) {
          return symbol;
        }
      }
      offset = start + qualifiedName.length;
    }
    return undefined;
  }

  /**
   * Scans the whole file, but only accepts a match when every occurrence of the
   * name resolves to the same declaration. Returning the first same-named
   * symbol would otherwise cache the wrong nominal symbol, and the wrong
   * implemented interfaces, for any file that declares two types with the same
   * simple name in different scopes.
   */
  private findUniqueTypeSymbol(
    type: CorsaType,
    lookup: TypeLookup,
    sourceText: string,
    typeSymbolName: string,
  ): CorsaSymbol | undefined {
    let uniqueSymbol: CorsaSymbol | undefined;
    let uniqueKey: string | undefined;
    let offset = 0;
    while (offset < sourceText.length) {
      const position = findIdentifierPosition(
        sourceText,
        typeSymbolName,
        offset,
        sourceText.length,
      );
      if (position === undefined) {
        break;
      }
      const symbol = this.getMatchingSymbolAtPosition(
        type,
        lookup,
        sourceText,
        typeSymbolName,
        position,
      );
      if (symbol) {
        const key = symbolDeclarationKey(symbol);
        if (uniqueKey !== undefined && uniqueKey !== key) {
          return undefined;
        }
        uniqueSymbol ??= symbol;
        uniqueKey = key;
      }
      offset = position + typeSymbolName.length;
    }
    return uniqueSymbol;
  }

  private findMatchingTypeSymbol(
    type: CorsaType,
    lookup: TypeLookup,
    sourceText: string,
    typeSymbolName: string,
    start: number,
    end: number,
  ): CorsaSymbol | undefined {
    let offset = Math.max(0, start);
    const boundary = Math.min(sourceText.length, end);
    while (offset < boundary) {
      const position = findIdentifierPosition(sourceText, typeSymbolName, offset, boundary);
      if (position === undefined) {
        return undefined;
      }
      const symbol = this.getMatchingSymbolAtPosition(
        type,
        lookup,
        sourceText,
        typeSymbolName,
        position,
      );
      if (symbol) {
        return symbol;
      }
      offset = position + typeSymbolName.length;
    }
    return undefined;
  }

  private getMatchingSymbolAtPosition(
    type: CorsaType,
    lookup: TypeLookup,
    sourceText: string,
    typeSymbolName: string,
    position: number | undefined,
  ): CorsaSymbol | undefined {
    if (position === undefined || position === lookup.position) {
      return undefined;
    }
    const typeSymbol = this.getSymbolAtPosition(lookup.fileName, position, lookup.sourceText);
    if (!isUsableSymbol(typeSymbol) || typeSymbol.name !== typeSymbolName) {
      return undefined;
    }
    const uniqueDeclaration = uniqueClassDeclarationPosition(sourceText, typeSymbolName);
    const classStart = classDeclarationStartAtIdentifier(sourceText, position) ?? uniqueDeclaration;
    if (classStart !== undefined) {
      this.#classDeclarationByTypeId.set(type.id, {
        fileName: lookup.fileName,
        pos: classStart,
        end: sourceText.length,
        range: [classStart, sourceText.length],
      });
    }
    const symbolSearchRange =
      uniqueDeclaration === undefined
        ? (qualifiedNamespaceRangeAtIdentifier(sourceText, position) ??
          containingNamespaceRange(sourceText, position))
        : containingNamespaceRange(sourceText, uniqueDeclaration);
    if (symbolSearchRange) {
      this.#symbolSearchRangeByTypeId.set(type.id, symbolSearchRange);
      if (uniqueDeclaration !== undefined) {
        this.#typeLookupById.set(type.id, { ...lookup, symbolSearchRange });
      }
    } else if (uniqueDeclaration !== undefined) {
      // A reference can live inside a namespace while resolving to a
      // top-level declaration. Do not let the reference scope leak into the
      // next base-type lookup.
      this.#symbolSearchRangeByTypeId.delete(type.id);
      const { symbolSearchRange: _symbolSearchRange, ...unscopedLookup } = lookup;
      this.#typeLookupById.set(type.id, unscopedLookup);
    }
    return typeSymbol;
  }

  private getSymbolOfTypeById(typeId: string): CorsaSymbol | undefined {
    if (!this.#snapshot || typeId.trim().length === 0) {
      return undefined;
    }
    try {
      return this.rememberUsableSymbol(
        this.client().getSymbolOfType(
          this.#snapshot,
          typeId,
          // Stable runtimes resolve object handles per project, so the lookup
          // must name the project that produced the type rather than the first
          // project in the snapshot.
          this.#typeLookupById.get(typeId)?.projectId ?? this.#projects[0]?.id,
        ) as CorsaSymbol | null,
      );
    } catch (error) {
      if (isMissingTypeHandleError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  getNode(node: string | CorsaNode): CorsaNode | undefined {
    if (typeof node !== "string") {
      return node;
    }
    return this.#nodesById.get(node) ?? this.rememberNode(node);
  }

  getSourceTextForPath(path: string): string | undefined {
    return this.sourceTextForPath(path);
  }

  getClassDeclarationForType(type: CorsaType): CorsaNode | undefined {
    return this.#classDeclarationByTypeId.get(type.id);
  }

  getTypeLookupSource(
    type: CorsaType,
  ): { fileName: string; position: number; sourceText?: string } | undefined {
    const lookup = this.#typeLookupById.get(type.id);
    return lookup
      ? { fileName: lookup.fileName, position: lookup.position, sourceText: lookup.sourceText }
      : undefined;
  }

  rememberTypeLookupFromType(
    type: CorsaType | undefined,
    relatedType: CorsaType | undefined,
  ): void {
    if (!type || !relatedType || type.id === relatedType.id) {
      return;
    }
    const lookup = this.#typeLookupById.get(relatedType.id);
    if (lookup && !this.#typeLookupById.has(type.id)) {
      this.#typeLookupById.set(type.id, lookup);
    }
    const source = this.#typeSourceById.get(relatedType.id);
    if (source && !this.#typeSourceById.has(type.id)) {
      this.#typeSourceById.set(type.id, source);
    }
    const declarationFile = this.#typeDeclarationFileById.get(relatedType.id);
    if (declarationFile && !this.#typeDeclarationFileById.has(type.id)) {
      this.#typeDeclarationFileById.set(type.id, declarationFile);
    }
    const symbolSearchRange = this.#symbolSearchRangeByTypeId.get(relatedType.id);
    if (symbolSearchRange && !this.#symbolSearchRangeByTypeId.has(type.id)) {
      this.#symbolSearchRangeByTypeId.set(type.id, symbolSearchRange);
    }
  }

  getTypeOfSymbol(symbol: CorsaSymbol): CorsaType | undefined {
    const type = this.rememberType(this.tryGetSymbolType(symbol, "getTypeOfSymbol"));
    this.rememberTypeSource(type, symbol.valueDeclaration);
    return type;
  }

  getTypeOfSymbolById(id: string): CorsaType | undefined {
    return this.rememberType(this.tryGetSymbolTypeId(id, "getTypeOfSymbol"));
  }

  getDeclaredTypeOfSymbol(symbol: CorsaSymbol): CorsaType | undefined {
    const type = this.rememberType(this.tryGetSymbolType(symbol, "getDeclaredTypeOfSymbol"));
    this.rememberTypeSource(type, symbol.valueDeclaration);
    return type;
  }

  getDeclaredTypeOfSymbolById(id: string): CorsaType | undefined {
    return this.rememberType(this.tryGetSymbolTypeId(id, "getDeclaredTypeOfSymbol"));
  }

  typeToString(type: CorsaType, flags?: number): string {
    try {
      const text = this.client().typeToString(
        this.#snapshot!,
        this.projectIdForType(type),
        type.id,
        undefined,
        flags,
      );
      if (flags === undefined) {
        this.#typeTextById.set(type.id, text);
      }
      return text;
    } catch (error) {
      const cached = flags === undefined ? this.#typeTextById.get(type.id) : undefined;
      if (cached !== undefined) {
        return cached;
      }
      throw error;
    }
  }

  getBaseTypeOfLiteralType(type: CorsaType): CorsaType | undefined {
    return this.withMissingTypeHandleFallback<CorsaType | undefined>(type, undefined, () =>
      this.rememberType(
        this.client().callJson("getBaseTypeOfLiteralType", {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
          type: type.id,
        }),
      ),
    );
  }

  getPropertiesOfType(type: CorsaType): readonly CorsaSymbol[] {
    return this.withMissingTypeHandleFallback<readonly CorsaSymbol[]>(type, [], () =>
      this.rememberSymbols(
        this.client().callJson("getPropertiesOfType", {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
          type: type.id,
        }) ?? [],
      ),
    );
  }

  getIndexInfosOfType(type: CorsaType): readonly CorsaIndexInfo[] {
    return this.withMissingTypeHandleFallback<readonly CorsaIndexInfo[]>(type, [], () =>
      this.rememberIndexInfos(
        this.client().callJson<readonly CorsaIndexInfo[] | null>("getIndexInfosOfType", {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
          type: type.id,
        }) ?? [],
      ),
    );
  }

  getSignaturesOfType(type: CorsaType, kind: number): readonly CorsaSignature[] {
    return this.withMissingTypeHandleFallback<readonly CorsaSignature[]>(type, [], () => {
      const source = this.sourceContextForType(type);
      return this.rememberSignatures(
        this.client().callJson("getSignaturesOfType", {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
          type: type.id,
          kind,
          ...source,
        }) ?? [],
      );
    });
  }

  private withMissingTypeHandleFallback<T>(type: CorsaType, fallback: T, operation: () => T): T {
    if (type.id.trim().length === 0) {
      return fallback;
    }
    try {
      return operation();
    } catch (error) {
      if (isMissingTypeHandleError(error)) {
        return fallback;
      }
      throw error;
    }
  }

  getCallSignatureFacts(
    type: CorsaType,
    kind: number,
    argumentTypeTexts: readonly (readonly string[])[],
    explicitTypeArgumentTexts: readonly string[],
  ): CorsaCallSignatureFacts {
    return this.withMissingTypeHandleFallback<CorsaCallSignatureFacts>(type, {}, () => {
      const source = this.sourceContextForType(type);
      const facts = this.client().callJson<CorsaCallSignatureFacts>("getCallSignatureFacts", {
        snapshot: this.#snapshot,
        project: this.projectIdForType(type),
        type: type.id,
        kind,
        ...source,
        argumentTypeTexts,
        explicitTypeArgumentTexts,
      });
      if (facts?.signature) {
        this.rememberSignature(facts.signature);
      }
      return facts ?? {};
    });
  }

  getReturnTypeOfSignature(signature: CorsaSignature): CorsaType | undefined {
    if (signature.id.trim().length === 0) {
      return undefined;
    }
    try {
      return this.rememberType(
        this.client().callJson("getReturnTypeOfSignature", {
          snapshot: this.#snapshot,
          project: this.projectId(),
          signature: signature.id,
        }),
      );
    } catch (error) {
      if (isMissingTypeHandleError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  getTypePredicateOfSignature(signature: CorsaSignature): CorsaTypePredicate | undefined {
    if (signature.id.trim().length === 0) {
      return undefined;
    }
    let predicate: CorsaTypePredicate | undefined;
    try {
      predicate = this.client().callJson<CorsaTypePredicate | undefined>(
        "getTypePredicateOfSignature",
        {
          snapshot: this.#snapshot,
          project: this.projectId(),
          signature: signature.id,
        },
      );
    } catch (error) {
      if (isMissingTypeHandleError(error)) {
        return undefined;
      }
      throw error;
    }
    if (predicate?.type) {
      this.rememberType(predicate.type);
    }
    return predicate;
  }

  getNonNullableType(type: CorsaType): CorsaType | undefined {
    return this.callType("getNonNullableType", type);
  }

  /**
   * Returns the intrinsic `undefined` type of the project that owns `type`.
   * `type` only selects the project; its own handle is not sent. Returns
   * `undefined` when the runtime cannot answer, so callers fall back to the
   * type they already had.
   */
  getUndefinedType(type: CorsaType): CorsaType | undefined {
    try {
      return this.rememberType(
        this.client().callJson<CorsaType | null>("getUndefinedType", {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
        }) ?? undefined,
      );
    } catch {
      return undefined;
    }
  }

  getBaseTypes(type: CorsaType): readonly CorsaType[] {
    return this.withMissingTypeHandleFallback<readonly CorsaType[]>(type, [], () => {
      if (isSyntheticTypeHandle(type.id) || isArrayOrTupleLikeType(this, type)) {
        return [];
      }
      const cached = this.#baseTypesById.get(type.id);
      if (cached) {
        return cached;
      }
      const lookup = this.#typeLookupById.get(type.id);
      const relatedTypeLookup = lookup ? this.relatedTypeLookup(type, lookup) : undefined;
      const baseTypes = this.rememberTypes(
        this.client().callJson<readonly CorsaType[]>("getBaseTypes", {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
          type: type.id,
          texts: this.typeTexts(type),
        }) ?? [],
      );
      for (const baseType of baseTypes) {
        this.cacheTypeText(baseType);
        if (relatedTypeLookup && !this.#typeLookupById.has(baseType.id)) {
          this.#typeLookupById.set(baseType.id, relatedTypeLookup);
        }
      }
      this.#baseTypesById.set(type.id, baseTypes);
      return baseTypes;
    });
  }

  private relatedTypeLookup(type: CorsaType, lookup: TypeLookup): TypeLookup {
    if (lookup.symbolSearchRange) {
      return lookup;
    }
    const rememberedRange = this.#symbolSearchRangeByTypeId.get(type.id);
    if (rememberedRange) {
      return { ...lookup, symbolSearchRange: rememberedRange };
    }
    const cachedSymbol = this.#symbolsByTypeId.get(type.id);
    const symbol =
      cachedSymbol === null ? undefined : (cachedSymbol ?? this.getSymbolOfTypeUnchecked(type));
    const sourceText = lookup.sourceText ?? this.sourceTextForPath(lookup.fileName);
    if (!symbol || !sourceText) {
      return lookup;
    }
    const recoveredDeclaration = uniqueClassDeclarationPosition(sourceText, symbol.name);
    if (recoveredDeclaration !== undefined) {
      const recoveredRange =
        qualifiedBaseNamespaceRangeAtDeclaration(sourceText, recoveredDeclaration) ??
        containingNamespaceRange(sourceText, recoveredDeclaration);
      if (recoveredRange) {
        return { ...lookup, symbolSearchRange: recoveredRange };
      }
    }
    const declarationHandles = [symbol.valueDeclaration, ...(symbol.declarations ?? [])].filter(
      (handle): handle is string => handle !== undefined,
    );
    for (const handle of declarationHandles) {
      const declaration = this.getNode(handle);
      if (!declaration || !pathsReferToSameFile(declaration.fileName, lookup.fileName)) {
        continue;
      }
      const symbolSearchRange =
        qualifiedBaseNamespaceRangeAtDeclaration(sourceText, declaration.pos) ??
        containingNamespaceRange(sourceText, declaration.pos);
      if (symbolSearchRange) {
        return { ...lookup, symbolSearchRange };
      }
    }
    return lookup;
  }

  getCachedImplementedTypes(typeId: string): readonly CorsaType[] | undefined {
    return this.#implementedTypesById.get(typeId);
  }

  cacheImplementedTypes(typeId: string, types: readonly CorsaType[]): readonly CorsaType[] {
    this.#implementedTypesById.set(typeId, types);
    return types;
  }

  getCachedOwnImplementedTypes(typeId: string): readonly CorsaType[] | undefined {
    return this.#ownImplementedTypesById.get(typeId);
  }

  cacheOwnImplementedTypes(typeId: string, types: readonly CorsaType[]): readonly CorsaType[] {
    this.#ownImplementedTypesById.set(typeId, types);
    return types;
  }

  getTypeArguments(type: CorsaType): readonly CorsaType[] {
    return this.withMissingTypeHandleFallback<readonly CorsaType[]>(type, [], () => {
      // A mapped utility type such as `Readonly<Dog>` writes its argument
      // through an alias, and upstream `getTypeArguments` panics on it. The
      // checker still knows the alias arguments, and unlike the source-range
      // fallback below it answers with real type handles, so the result stays
      // usable for follow-up lookups like `getBaseTypes`.
      const aliasArguments = this.aliasTypeArguments(type);
      if (aliasArguments.length > 0) {
        return aliasArguments;
      }
      const source = this.sourceSliceForType(type);
      return this.rememberTypes(
        source
          ? (this.client().getTypeArgumentsAtSourceRange(
              this.#snapshot!,
              this.projectIdForType(type),
              type.id,
              type.objectFlags,
              source.node.fileName,
              source.node.pos,
              source.node.end,
              this.sourceTextForPath(source.node.fileName) ?? "",
            ) as unknown as readonly CorsaType[])
          : (this.client().getTypeArguments(
              this.#snapshot!,
              this.projectIdForType(type),
              type.id,
              type.objectFlags,
            ) as unknown as readonly CorsaType[]),
      );
    });
  }

  /**
   * Returns the type arguments a type was written with through a type alias.
   *
   * Empty when the type is not aliased, which is the common case.
   */
  private aliasTypeArguments(type: CorsaType): readonly CorsaType[] {
    if (((type.objectFlags ?? 0) & objectFlags.mapped) === 0) {
      return [];
    }
    try {
      return this.rememberTypes(
        this.client().callJson<readonly CorsaType[] | null>("getAliasTypeArgumentsOfType", {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
          type: type.id,
        }) ?? [],
      );
    } catch {
      return [];
    }
  }

  /**
   * Returns the alias symbol a type was written through, if any.
   *
   * The checker names an anonymous mapped type `__type`; the alias is what the
   * source actually said, so it is the symbol a rule wants to see.
   */
  private aliasSymbol(type: CorsaType): CorsaSymbol | undefined {
    try {
      return this.rememberUsableSymbol(
        this.client().callJson<CorsaSymbol | null>("getAliasSymbolOfType", {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
          type: type.id,
        }),
      );
    } catch {
      return undefined;
    }
  }

  getTypesOfType(type: CorsaType): readonly CorsaType[] {
    if (
      (type.flags & (typeFlags.union | typeFlags.intersection | typeFlags.templateLiteral)) ===
      0
    ) {
      return [];
    }
    return this.callTypeArray("getTypesOfType", type);
  }

  getTargetOfType(type: CorsaType): CorsaType | undefined {
    if (
      (type.flags & (typeFlags.index | typeFlags.stringMapping)) === 0 &&
      ((type.objectFlags ?? 0) & (objectFlags.reference | objectFlags.mapped)) === 0
    ) {
      return undefined;
    }
    const target = this.callType("getTargetOfType", type);
    this.cacheTypeText(target);
    return target;
  }

  getTypeParametersOfType(type: CorsaType): readonly CorsaType[] {
    const flags = type.objectFlags ?? 0;
    if ((type.flags & typeFlags.object) === 0 || (flags & objectFlags.classOrInterface) === 0) {
      return [];
    }
    return this.callTypeArray("getTypeParametersOfType", type);
  }

  getOuterTypeParametersOfType(type: CorsaType): readonly CorsaType[] {
    const flags = type.objectFlags ?? 0;
    if ((type.flags & typeFlags.object) === 0 || (flags & objectFlags.classOrInterface) === 0) {
      return [];
    }
    return this.callTypeArray("getOuterTypeParametersOfType", type);
  }

  getLocalTypeParametersOfType(type: CorsaType): readonly CorsaType[] {
    const flags = type.objectFlags ?? 0;
    if ((type.flags & typeFlags.object) === 0 || (flags & objectFlags.classOrInterface) === 0) {
      return [];
    }
    return this.callTypeArray("getLocalTypeParametersOfType", type);
  }

  getObjectTypeOfType(type: CorsaType): CorsaType | undefined {
    return (type.flags & typeFlags.indexedAccess) !== 0
      ? this.callType("getObjectTypeOfType", type)
      : undefined;
  }

  getIndexTypeOfType(type: CorsaType): CorsaType | undefined {
    return (type.flags & typeFlags.indexedAccess) !== 0
      ? this.callType("getIndexTypeOfType", type)
      : undefined;
  }

  getCheckTypeOfType(type: CorsaType): CorsaType | undefined {
    return (type.flags & typeFlags.conditional) !== 0
      ? this.callType("getCheckTypeOfType", type)
      : undefined;
  }

  getExtendsTypeOfType(type: CorsaType): CorsaType | undefined {
    return (type.flags & typeFlags.conditional) !== 0
      ? this.callType("getExtendsTypeOfType", type)
      : undefined;
  }

  getBaseTypeOfType(type: CorsaType): CorsaType | undefined {
    return (type.flags & typeFlags.substitution) !== 0
      ? this.callType("getBaseTypeOfType", type)
      : undefined;
  }

  getConstraintOfType(type: CorsaType): CorsaType | undefined {
    return this.withMissingTypeHandleFallback<CorsaType | undefined>(type, undefined, () =>
      this.rememberType(
        this.client().getConstraintOfType(this.#snapshot!, this.projectIdForType(type), type.id) as
          | CorsaType
          | undefined,
      ),
    );
  }

  private callType(method: string, type: CorsaType): CorsaType | undefined {
    return this.withMissingTypeHandleFallback<CorsaType | undefined>(type, undefined, () =>
      this.rememberType(
        this.client().callJson<CorsaType | null>(method, {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
          type: type.id,
        }) ?? undefined,
      ),
    );
  }

  private callTypeArray(method: string, type: CorsaType): readonly CorsaType[] {
    return this.withMissingTypeHandleFallback<readonly CorsaType[]>(type, [], () =>
      this.rememberTypes(
        this.client().callJson<readonly CorsaType[] | null>(method, {
          snapshot: this.#snapshot,
          project: this.projectIdForType(type),
          type: type.id,
        }) ?? [],
      ),
    );
  }

  private tryGetSymbolType(
    symbol: CorsaSymbol,
    method: "getTypeOfSymbol" | "getDeclaredTypeOfSymbol",
  ): CorsaType | undefined {
    return this.tryGetSymbolTypeId(symbol.id, method);
  }

  private tryGetSymbolTypeId(
    id: string,
    method: "getTypeOfSymbol" | "getDeclaredTypeOfSymbol",
  ): CorsaType | undefined {
    try {
      return this.client()[method](this.#snapshot!, this.projectId(), id) as CorsaType | undefined;
    } catch {
      return undefined;
    }
  }

  private sourceSliceForType(type: CorsaType): SourceSlice | undefined {
    const cached = this.#typeSourceById.get(type.id);
    if (cached) {
      return cached;
    }
    const lookup = this.#typeLookupById.get(type.id);
    if (lookup) {
      const symbol = this.getSymbolAtPosition(lookup.fileName, lookup.position, lookup.sourceText);
      this.rememberTypeSource(type, symbol?.valueDeclaration);
      const fromLookup = this.#typeSourceById.get(type.id);
      if (fromLookup) {
        return fromLookup;
      }
    }
    if (type.symbol) {
      const symbol = this.getSymbol(type.symbol);
      this.rememberTypeSource(type, symbol?.valueDeclaration);
    }
    return this.#typeSourceById.get(type.id);
  }

  private rememberType<T extends CorsaType | undefined>(type: T): T {
    if (type) {
      normalizeType(type);
      this.#snapshotHasIssuedHandles = true;
    }
    if (type?.symbol) {
      this.#symbolTypeById.set(type.symbol, type.id);
    }
    if (type?.texts?.[0]) {
      this.#typeTextById.set(type.id, type.texts[0]);
    }
    return type;
  }

  private rememberTypes<T extends readonly CorsaType[]>(types: T): T {
    for (const type of types) {
      this.rememberType(type);
    }
    return types;
  }

  private rememberIndexInfos<T extends readonly CorsaIndexInfo[]>(infos: T): T {
    for (const info of infos) {
      this.rememberType(info.keyType);
      this.rememberType(info.valueType);
    }
    return infos;
  }

  private rememberTypeSource(type: CorsaType | undefined, handle: string | undefined): void {
    if (!type || !handle || this.#typeSourceById.has(type.id)) {
      return;
    }
    const source = this.sourceSliceForHandle(handle);
    if (source) {
      this.#typeSourceById.set(type.id, source);
      return;
    }
    // A compact TypeScript 7 declaration handle carries no source range, but
    // its path still identifies the declaring file for file-scoped requests.
    const node = this.getNode(handle);
    if (node?.positionless) {
      this.#typeDeclarationFileById.set(type.id, node.fileName);
    }
  }

  private rememberTypeSourceRange(
    type: CorsaType,
    fileName: string,
    start: number,
    end: number,
    sourceText: string | undefined,
  ): void {
    if (
      this.#typeSourceById.has(type.id) ||
      !sourceText ||
      start < 0 ||
      end > sourceText.length ||
      start >= end
    ) {
      return;
    }
    const node = {
      fileName,
      pos: start,
      end,
      range: [start, end] as const,
    };
    this.#typeSourceById.set(type.id, {
      node,
    });
  }

  private cacheTypeText(type: CorsaType | undefined): void {
    if (!type || this.#typeTextById.has(type.id)) {
      return;
    }
    try {
      this.#typeTextById.set(
        type.id,
        this.client().typeToString(this.#snapshot!, this.projectId(), type.id),
      );
    } catch {
      // Some upstream handles are only renderable before a later relation query.
    }
  }

  private typeTexts(type: CorsaType): readonly string[] {
    if (Array.isArray(type.texts) && type.texts.length > 0) {
      return type.texts;
    }
    const cached = this.#typeTextById.get(type.id);
    return cached === undefined ? [] : [cached];
  }

  private sourceContextForType(type: CorsaType): { file?: string; sourceText?: string } {
    const lookup = this.#typeLookupById.get(type.id);
    if (lookup) {
      const sourceText = lookup.sourceText ?? this.sourceTextForPath(lookup.fileName);
      return sourceText ? { file: lookup.fileName, sourceText } : {};
    }
    const source = this.#typeSourceById.get(type.id);
    if (source) {
      const sourceText = this.sourceTextForPath(source.node.fileName);
      return sourceText ? { file: source.node.fileName, sourceText } : {};
    }
    const declarationFile = this.#typeDeclarationFileById.get(type.id);
    if (declarationFile) {
      const sourceText = this.sourceTextForPath(declarationFile);
      return sourceText ? { file: declarationFile, sourceText } : {};
    }
    return {};
  }

  private rememberSymbol<T extends CorsaSymbol | undefined>(symbol: T): T {
    if (!symbol) {
      return symbol;
    }
    normalizeSymbol(symbol);
    this.#snapshotHasIssuedHandles = true;
    this.#symbolsById.set(symbol.id, symbol);
    return symbol;
  }

  private rememberUsableSymbol(symbol: CorsaSymbol | null | undefined): CorsaSymbol | undefined {
    return isUsableSymbol(symbol) ? this.rememberSymbol(symbol) : undefined;
  }

  private rememberSymbols<T extends readonly CorsaSymbol[]>(symbols: T): T {
    for (const symbol of symbols) {
      this.rememberSymbol(symbol);
    }
    return symbols;
  }

  private rememberSignatures<T extends readonly CorsaSignature[]>(signatures: T): T {
    for (const signature of signatures) {
      this.rememberSignature(signature);
    }
    return signatures;
  }

  private rememberSignature(signature: CorsaSignature): CorsaSignature {
    normalizeSignature(signature);
    if (signature.declaration) {
      this.rememberNode(signature.declaration);
    }
    for (const symbol of signature.parameterSymbols ?? []) {
      this.rememberSymbol(symbol);
    }
    if (signature.thisParameterSymbol) {
      this.rememberSymbol(signature.thisParameterSymbol);
    }
    return signature;
  }

  private rememberNode(handle: string): CorsaNode | undefined {
    const parsed = parseNodeHandle(handle, (fileName) => this.sourceLengthForPath(fileName));
    if (!parsed) {
      return undefined;
    }
    this.#nodesById.set(handle, parsed);
    return parsed;
  }

  private clearHandleCaches(): void {
    this.#symbolsById.clear();
    this.#symbolsByTypeId.clear();
    this.#symbolTypeById.clear();
    this.#nodesById.clear();
    this.#baseTypesById.clear();
    this.#implementedTypesById.clear();
    this.#ownImplementedTypesById.clear();
    this.#typeLookupById.clear();
    this.#typeSourceById.clear();
    this.#typeDeclarationFileById.clear();
    this.#classDeclarationByTypeId.clear();
    this.#symbolSearchRangeByTypeId.clear();
    this.#sourceLengthByPath.clear();
    this.#jsDocTagsBySymbolId.clear();
    this.#crossFileSourceTextByPath.clear();
    this.#snapshotHasIssuedHandles = false;
  }

  private sourceLengthForPath(path: string): number | undefined {
    const cached = this.#sourceLengthByPath.get(path);
    if (cached !== undefined) {
      return cached;
    }
    const length = this.sourceTextForPath(path)?.length;
    if (length !== undefined) {
      this.#sourceLengthByPath.set(path, length);
    }
    return length;
  }

  private sourceSliceForHandle(handle: string): SourceSlice | undefined {
    const node = this.getNode(handle);
    // A compact TypeScript 7 handle carries a node id and a syntax kind instead
    // of source offsets, so its parsed range must never become a source range.
    if (!node || node.positionless) {
      return undefined;
    }
    const sourceText = this.sourceTextForPath(node.fileName);
    if (!sourceText || node.pos < 0 || node.end > sourceText.length || node.pos >= node.end) {
      return undefined;
    }
    return {
      node,
    };
  }

  /**
   * Rate-limits the per-query `statSync`: while the same lint source text is
   * being processed and the cache lifetime has not elapsed, the last observed
   * mtime is authoritative. Every type query used to stat the file.
   */
  private statMtimeMsThrottled(
    fileName: string,
    sourceText: string | undefined,
    cached: FileCache | undefined,
    now: number,
  ): number {
    const entry = this.#statByPath.get(fileName);
    if (
      entry &&
      now - entry.at <= this.runtime.cacheLifetimeMs &&
      cached !== undefined &&
      cached.lintSourceText === sourceText
    ) {
      return entry.mtimeMs;
    }
    const mtimeMs = statMtimeMs(fileName);
    this.#statByPath.set(fileName, { mtimeMs, at: now });
    return mtimeMs;
  }

  private sourceTextForPath(path: string): string | undefined {
    const direct = this.#files.get(path);
    if (direct) {
      return direct.lintSourceText ?? direct.sourceText ?? readFileOrUndefined(path);
    }
    for (const [fileName, cached] of this.#files) {
      if (pathsReferToSameFile(fileName, path)) {
        return cached.lintSourceText ?? cached.sourceText ?? readFileOrUndefined(fileName);
      }
    }
    if (this.#crossFileSourceTextByPath.has(path)) {
      return this.#crossFileSourceTextByPath.get(path);
    }
    const text = readFileOrUndefined(path) ?? readFileOrUndefined(`${this.runtime.cwd}/${path}`);
    this.#crossFileSourceTextByPath.set(path, text);
    return text;
  }

  private withTransportRecovery<T>(operation: () => T, action: string): T {
    if (this.#fatalTransportError) {
      throw this.#fatalTransportError;
    }
    try {
      return operation();
    } catch (error) {
      if (!isRecoverableTransportError(error)) {
        throw error;
      }
      this.resetClientAfterTransportFailure();
      try {
        return operation();
      } catch (retryError) {
        if (!isRecoverableTransportError(retryError)) {
          throw retryError;
        }
        const fatal = new Error(
          `corsa type-aware backend exited while ${action}; restarted the session, but the retry failed`,
        );
        (fatal as Error & { cause?: unknown }).cause = retryError;
        this.#fatalTransportError = fatal;
        throw fatal;
      }
    }
  }

  private resetClientAfterTransportFailure(): void {
    this.tryCloseClient();
    this.#client = undefined;
    this.#config = undefined;
    this.#snapshot = undefined;
    this.#projects = [];
    this.#files.clear();
    this.clearHandleCaches();
    this.#typeTextById.clear();
    this.#lastRefreshMs = 0;
    this.#supportsOverlayChanges = undefined;
    this.#fatalTransportError = undefined;
    this.#mapperExtensions = undefined;
  }

  private tryReleaseHandle(handle: string): void {
    try {
      this.#client?.releaseHandle(handle);
    } catch (error) {
      if (!isRecoverableTransportError(error)) {
        throw error;
      }
    }
  }

  private tryCloseClient(): void {
    try {
      this.#client?.close();
    } catch (error) {
      if (!isRecoverableTransportError(error)) {
        throw error;
      }
    }
  }

  private client(): CorsaApiClient {
    if (!this.#client) {
      this.#client = CorsaApiClient.spawn({
        executable: this.runtime.executable,
        cwd: this.runtime.cwd,
        mode: this.runtime.mode,
        runExternalCode: this.runtime.runExternalCode,
      });
      this.#client.initialize();
    }
    return this.#client;
  }

  private config(): { options: unknown; fileNames: string[] } {
    if (!this.#config) {
      this.#config = this.client().parseConfigFile(this.project.configPath);
    }
    const config = this.#config;
    if (!config) {
      throw new Error(`corsa oxlint could not parse a Corsa config for ${this.project.configPath}`);
    }
    return config;
  }

  private fileState(fileName: string, sourceText?: string): FileCache {
    const prepared = this.refreshIfNeeded(fileName, sourceText);
    const current = this.#files.get(fileName);
    if (current) {
      return current;
    }
    const project = this.client().callJson<ProjectResponse | null>("getDefaultProjectForFile", {
      snapshot: this.#snapshot,
      file: fileName,
    });
    const state: FileCache = {
      mtimeMs: prepared.mtimeMs,
      lintSourceText: prepared.lintSourceText,
      sourceText: prepared.sourceText,
      projectId: project?.id ?? this.projectId(),
      typeByPosition: new Map(),
      typeBySourceRange: new Map(),
      symbolByPosition: new Map(),
    };
    this.#files.set(fileName, state);
    return state;
  }

  /**
   * Content mapper state for `fileName`, or `undefined` when no mapper owns it.
   *
   * Resolving it costs one `getSourceFile` request per file, so the lookup is
   * skipped entirely unless the project declares a mapper that claims the
   * file's extension.
   */
  getContentMapping(fileName: string, sourceText?: string): ContentMapping | undefined {
    return this.withTransportRecovery(
      () => this.contentMappingFor(fileName, this.fileState(fileName, sourceText)),
      "reading content mapper state",
    );
  }

  /** Content mappers the project's `tsconfig` declares. */
  getContentMappers(): readonly ContentMapperDefinition[] {
    return this.withTransportRecovery(
      () => contentMappersFromConfig(this.config()),
      "reading content mappers",
    );
  }

  private contentMappingFor(fileName: string, state: FileCache): ContentMapping | undefined {
    if (state.contentMapping !== undefined) {
      return state.contentMapping ?? undefined;
    }
    state.contentMapping = null;
    if (!this.mapperOwnedExtensions().some((extension) => fileName.endsWith(extension))) {
      return undefined;
    }
    const sourceFile = this.decodeSourceFileForMapping(fileName, state);
    const mapping = sourceFile?.contentMapping;
    if (mapping) {
      state.contentMapping = {
        contentMapper: mapping.contentMapper,
        virtualFileName: mapping.virtualFileName,
        virtualText: sourceFile.text,
        spanMap: CorsaSpanMap.fromSegments(mapping.spanMap),
      };
    }
    return state.contentMapping ?? undefined;
  }

  /**
   * Decodes a file's source-file record, or `undefined` when it cannot be read.
   *
   * A runtime whose binary source-file protocol this build does not decode is
   * treated as "not content mapped", which is how the bridge behaved before it
   * understood mappers at all. Transport failures still propagate so the
   * session can restart the worker.
   */
  private decodeSourceFileForMapping(
    fileName: string,
    state: FileCache,
  ): EncodedSourceFile | undefined {
    try {
      return (
        this.client().getEncodedSourceFile(this.#snapshot!, state.projectId, fileName) ?? undefined
      );
    } catch (error) {
      if (isRecoverableTransportError(error)) {
        throw error;
      }
      return undefined;
    }
  }

  /**
   * Translates an authored position into the position the checker knows.
   *
   * Returns the position unchanged for files no mapper owns, and `undefined`
   * when the authored position has no counterpart in the virtual text — text
   * the checker never saw has no type or symbol to report.
   */
  private checkerPosition(
    fileName: string,
    state: FileCache,
    position: number,
  ): number | undefined {
    const mapping = this.contentMappingFor(fileName, state);
    if (!mapping) {
      return position;
    }
    const projections = mapping.spanMap.originalToVirtualPositions(position, SpanMap.Feature.Hover);
    return projections[0]?.position;
  }

  private mapperOwnedExtensions(): readonly string[] {
    if (!this.#mapperExtensions) {
      this.#mapperExtensions = contentMappersFromConfig(this.config()).flatMap(
        (mapper) => mapper.extensions,
      );
    }
    return this.#mapperExtensions;
  }

  private refreshIfNeeded(fileName: string, sourceText?: string): PreparedFileState {
    const now = Date.now();
    const expired = now - this.#lastRefreshMs > this.runtime.cacheLifetimeMs;
    const cached = this.#files.get(fileName);
    const mtimeMs = this.statMtimeMsThrottled(fileName, sourceText, cached, now);
    const overlayText = this.supportedOverlayText(fileName, sourceText, mtimeMs, cached);
    const mtimeChanged = cached !== undefined && mtimeMs !== cached.mtimeMs;
    const textChanged = overlayText !== cached?.sourceText;
    const prepared = {
      mtimeMs,
      lintSourceText: sourceText,
      sourceText: overlayText,
    };
    const stale =
      !this.#snapshot ||
      mtimeChanged ||
      textChanged ||
      (expired && !this.#snapshotHasIssuedHandles);
    if (!stale) {
      return prepared;
    }
    const previous = this.#snapshot;
    const overlayChanges = this.overlayChanges(fileName, overlayText, cached);
    const response = this.client().updateSnapshot({
      ...(previous
        ? { fileChanges: { changed: [fileName] } }
        : { openProject: this.project.configPath }),
      ...(overlayChanges === undefined ? {} : { overlayChanges }),
    });
    this.#snapshot = response.snapshot;
    this.#projects = response.projects;
    this.#lastRefreshMs = now;
    this.#files.clear();
    this.clearHandleCaches();
    if (previous && previous !== this.#snapshot) {
      this.tryReleaseHandle(previous);
    }
    return prepared;
  }

  private projectId(): string {
    const id = this.#projects[0]?.id;
    if (!id) {
      throw new Error(
        `corsa oxlint could not resolve a Corsa project for ${this.project.filename}`,
      );
    }
    return id;
  }

  /**
   * Resolves the project a type handle must be looked up in.
   *
   * Stable TypeScript 7 runtimes resolve object handles per project and reject
   * project-less lookups with `empty project ID for type handle <n>`, so every
   * request that carries a type handle has to name a project. Prefer the
   * project that issued the handle over the first project in the snapshot: a
   * handle minted by one project is not resolvable in another.
   */
  private projectIdForType(type: CorsaType): string {
    return this.#typeLookupById.get(type.id)?.projectId ?? this.projectId();
  }

  private supportedOverlayText(
    fileName: string,
    sourceText: string | undefined,
    mtimeMs: number,
    cached?: FileCache,
  ): string | undefined {
    if (sourceText === undefined || !this.supportsOverlayChanges()) {
      return undefined;
    }
    if (cached?.lintSourceText === sourceText && cached.mtimeMs === mtimeMs) {
      return cached.sourceText;
    }
    return overlayTextFor(fileName, sourceText);
  }

  private overlayChanges(
    fileName: string,
    overlayText: string | undefined,
    cached?: FileCache,
  ):
    | {
        upsert?: { document: string; text: string; languageId: string }[];
        delete?: string[];
      }
    | undefined {
    if (!this.supportsOverlayChanges()) {
      return undefined;
    }
    if (overlayText !== undefined) {
      return {
        upsert: [
          {
            document: fileName,
            text: overlayText,
            languageId: languageIdFor(fileName),
          },
        ],
      };
    }
    if (cached?.sourceText !== undefined) {
      return { delete: [fileName] };
    }
    return undefined;
  }

  private supportsOverlayChanges(): boolean {
    if (this.#supportsOverlayChanges !== undefined) {
      return this.#supportsOverlayChanges;
    }
    try {
      const capabilities = this.client().callJson<{
        overlay?: { updateSnapshotOverlayChanges?: boolean };
      }>("describeCapabilities");
      this.#supportsOverlayChanges = capabilities?.overlay?.updateSnapshotOverlayChanges === true;
    } catch {
      this.#supportsOverlayChanges = false;
    }
    return this.#supportsOverlayChanges;
  }
}

function isArrayOrTupleLikeType(session: CorsaProjectSession, type: CorsaType): boolean {
  const texts =
    Array.isArray(type.texts) && type.texts.length > 0 ? type.texts : [session.typeToString(type)];
  return texts.some((text) => {
    const normalized = text.trimStart();
    return (
      normalized.startsWith("readonly [") || normalized.startsWith("[") || normalized.endsWith("[]")
    );
  });
}

function isUsableSymbol(symbol: CorsaSymbol | null | undefined): symbol is CorsaSymbol {
  return symbol != null && !symbol.name.includes("\ufffd");
}

/**
 * Reports whether a symbol is the checker's anonymous type-literal symbol.
 *
 * These are reported as `__type` and carry no information a rule can act on.
 */
function isAnonymousTypeLiteralSymbol(symbol: CorsaSymbol | undefined): boolean {
  return symbol !== undefined && (symbol.flags & symbolFlags.typeLiteral) !== 0;
}

function isSyntheticTypeHandle(handle: string): boolean {
  return handle.startsWith("synthetic-");
}

function typeSymbolNameFromTexts(texts: readonly string[]): string | undefined {
  for (const text of texts) {
    const match =
      /^(?:typeof\s+)?(?:[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*\.)*([$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*)(?:\s*<|$)/u.exec(
        text.trim(),
      );
    if (match?.[1]) {
      return match[1];
    }
  }
  return undefined;
}

/**
 * Collects the qualified spellings of `typeSymbolName` (such as `Second.Base`)
 * carried by a type's rendered texts. These keep the container context that
 * `typeSymbolNameFromTexts` drops.
 */
function qualifiedTypeNamesFromTexts(
  texts: readonly string[],
  typeSymbolName: string,
): readonly string[] {
  const qualifiedNames: string[] = [];
  for (const text of texts) {
    const rendered = text.trim().replace(/^typeof\s+/u, "");
    const typeArgumentStart = rendered.indexOf("<");
    const withoutTypeArguments =
      typeArgumentStart < 0 ? rendered : rendered.slice(0, typeArgumentStart);
    const name = withoutTypeArguments.trimEnd();
    if (name.endsWith(`.${typeSymbolName}`) && !qualifiedNames.includes(name)) {
      qualifiedNames.push(name);
    }
  }
  return qualifiedNames;
}

/**
 * Identifies a symbol by its declaration handle, which encodes a source range
 * and therefore stays comparable across separate lookups, unlike the opaque
 * symbol handle.
 */
function symbolDeclarationKey(symbol: CorsaSymbol): string {
  return symbol.valueDeclaration ?? symbol.declarations[0] ?? symbol.id;
}

function classDeclarationStartAtIdentifier(
  sourceText: string,
  identifierPosition: number,
): number | undefined {
  const prefixStart = Math.max(0, identifierPosition - 128);
  const prefix = sourceText.slice(prefixStart, identifierPosition);
  const match = /\bclass\s*$/u.exec(prefix);
  return match ? prefixStart + match.index : undefined;
}

/**
 * Returns the offset of the only `class <className>` declaration in the source,
 * or `undefined` when the file has none or more than one.
 *
 * Matches inside comments and string literals are ignored, so text such as
 * `// class Descendant` neither shadows nor duplicates a real declaration.
 */
export function uniqueClassDeclarationPosition(
  sourceText: string,
  className: string,
): number | undefined {
  const escapedName = className.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declarationPattern = new RegExp(`\\bclass\\s+${escapedName}\\b`, "gu");
  const codePositions = codePositionMask(sourceText);
  let unique: number | undefined;
  for (
    let declaration = declarationPattern.exec(sourceText);
    declaration;
    declaration = declarationPattern.exec(sourceText)
  ) {
    if (codePositions[declaration.index] !== 1) {
      continue;
    }
    if (unique !== undefined) {
      return undefined;
    }
    unique = declaration.index;
  }
  return unique;
}

/**
 * Marks each offset that is executable code rather than comment or string
 * literal content, using the same scanner as the namespace range helpers.
 */
function codePositionMask(sourceText: string): Uint8Array {
  const mask = new Uint8Array(sourceText.length);
  const scanner = createSourceScanner();
  for (let index = 0; index < sourceText.length; index += 1) {
    const nextIndex = scanner.skip(sourceText, index);
    if (nextIndex > index) {
      index = nextIndex - 1;
      continue;
    }
    mask[index] = 1;
  }
  return mask;
}

function qualifiedNamespaceRangeAtIdentifier(
  sourceText: string,
  identifierPosition: number,
): SourceRange | undefined {
  const prefixStart = Math.max(0, identifierPosition - 256);
  const prefix = sourceText.slice(prefixStart, identifierPosition);
  const match = /([$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*)\s*\.\s*$/u.exec(prefix);
  return match?.[1] ? namespaceRangeByName(sourceText, match[1]) : undefined;
}

function qualifiedBaseNamespaceRangeAtDeclaration(
  sourceText: string,
  declarationPosition: number,
): SourceRange | undefined {
  const headerEnd = sourceText.indexOf("{", declarationPosition);
  const header = sourceText.slice(
    declarationPosition,
    headerEnd < 0 ? declarationPosition + 512 : headerEnd,
  );
  const match =
    /\bextends\s+(?:[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*\.)+([$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*)/u.exec(
      header,
    );
  if (!match) {
    return undefined;
  }
  const qualifiedBase = match[0].slice("extends".length).trim();
  const qualifiers = qualifiedBase.split(".");
  const qualifier = qualifiers[qualifiers.length - 2];
  return qualifier ? namespaceRangeByName(sourceText, qualifier) : undefined;
}

function namespaceRangeByName(sourceText: string, name: string): SourceRange | undefined {
  const escapedName = name.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declarationPattern = new RegExp(`\\b(?:namespace|module)\\s+${escapedName}\\s*\\{`, "gu");
  const declaration = declarationPattern.exec(sourceText);
  if (!declaration) {
    return undefined;
  }
  const open = declaration.index + declaration[0].lastIndexOf("{");
  const scanner = createSourceScanner();
  let depth = 1;
  for (let index = open + 1; index < sourceText.length; index += 1) {
    const nextIndex = scanner.skip(sourceText, index);
    if (nextIndex > index) {
      index = nextIndex - 1;
      continue;
    }
    if (sourceText[index] === "{") {
      depth += 1;
    } else if (sourceText[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return { start: open + 1, end: index };
      }
    }
  }
  return undefined;
}

function containingNamespaceRange(sourceText: string, position: number): SourceRange | undefined {
  const scanner = createSourceScanner();
  const blocks: { start: number; namespace: boolean }[] = [];
  let pendingNamespace = false;
  let innermost: SourceRange | undefined;
  for (let index = 0; index < sourceText.length; index += 1) {
    const nextIndex = scanner.skip(sourceText, index);
    if (nextIndex > index) {
      index = nextIndex - 1;
      continue;
    }
    const char = sourceText[index];
    if (isIdentifierStart(char)) {
      let end = index + 1;
      while (isIdentifierPart(sourceText[end])) {
        end += 1;
      }
      const identifier = sourceText.slice(index, end);
      if (identifier === "namespace" || identifier === "module") {
        pendingNamespace = true;
      }
      index = end - 1;
      continue;
    }
    if (char === "{") {
      blocks.push({ start: index + 1, namespace: pendingNamespace });
      pendingNamespace = false;
      continue;
    }
    if (char === "}") {
      const block = blocks.pop();
      if (
        block?.namespace &&
        block.start <= position &&
        position < index &&
        (!innermost || block.start >= innermost.start)
      ) {
        innermost = { start: block.start, end: index };
      }
      continue;
    }
    if (pendingNamespace && (char === ";" || char === "=")) {
      pendingNamespace = false;
    }
  }
  return innermost;
}

function createSourceScanner(): {
  skip(text: string, index: number): number;
} {
  let quote: string | undefined;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  return {
    skip(text, index) {
      const char = text[index];
      const next = text[index + 1];
      if (inLineComment) {
        if (char === "\n" || char === "\r") {
          inLineComment = false;
        }
        return index + 1;
      }
      if (inBlockComment) {
        if (char === "*" && next === "/") {
          inBlockComment = false;
          return index + 2;
        }
        return index + 1;
      }
      if (quote) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === quote) {
          quote = undefined;
        }
        return index + 1;
      }
      if (char === "/" && next === "/") {
        inLineComment = true;
        return index + 2;
      }
      if (char === "/" && next === "*") {
        inBlockComment = true;
        return index + 2;
      }
      if (char === '"' || char === "'" || char === "`") {
        quote = char;
        return index + 1;
      }
      return index;
    },
  };
}

function isIdentifierStart(char: string | undefined): boolean {
  return char !== undefined && /[$_\p{ID_Start}]/u.test(char);
}

function findIdentifierPosition(
  sourceText: string,
  identifier: string,
  start: number,
  end: number,
): number | undefined {
  const boundedEnd = Math.min(sourceText.length, end);
  let position = sourceText.indexOf(identifier, Math.max(0, start));
  while (position >= 0 && position < boundedEnd) {
    const before = position > 0 ? sourceText[position - 1] : undefined;
    const after = sourceText[position + identifier.length];
    if (!isIdentifierPart(before) && !isIdentifierPart(after)) {
      return position;
    }
    position = sourceText.indexOf(identifier, position + identifier.length);
  }
  return undefined;
}

function isIdentifierPart(char: string | undefined): boolean {
  return char !== undefined && /[$_\u200c\u200d\p{ID_Continue}]/u.test(char);
}

function pathsReferToSameFile(left: string, right: string): boolean {
  const normalizedLeft = left.replaceAll("\\", "/").toLowerCase();
  const normalizedRight = right.replaceAll("\\", "/").toLowerCase();
  return (
    normalizedLeft === normalizedRight ||
    normalizedLeft.endsWith(`/${normalizedRight}`) ||
    normalizedRight.endsWith(`/${normalizedLeft}`)
  );
}

function normalizeType(type: CorsaType): void {
  const mutable = type as {
    id: string;
    symbol?: string;
  };
  mutable.id = handleString((type as { id: unknown }).id);
  const symbol = (type as { symbol?: unknown }).symbol;
  if (symbol != null) {
    mutable.symbol = handleString(symbol);
  }
}

function normalizeSymbol(symbol: CorsaSymbol): void {
  const mutable = symbol as unknown as {
    id: string;
    declarations?: string[];
    valueDeclaration?: string;
  };
  mutable.id = handleString((symbol as { id: unknown }).id);
  const declarations = (symbol as { declarations?: readonly unknown[] }).declarations;
  if (Array.isArray(declarations)) {
    mutable.declarations = declarations.map(handleString);
  }
  const valueDeclaration = (symbol as { valueDeclaration?: unknown }).valueDeclaration;
  if (valueDeclaration != null) {
    mutable.valueDeclaration = handleString(valueDeclaration);
  }
}

function normalizeSignature(signature: CorsaSignature): void {
  const mutable = signature as unknown as {
    id: string;
    declaration?: string;
    typeParameters?: string[];
    parameters?: string[];
    thisParameter?: string;
    target?: string;
  };
  mutable.id = handleString((signature as { id: unknown }).id);
  const declaration = (signature as { declaration?: unknown }).declaration;
  if (declaration != null) {
    mutable.declaration = handleString(declaration);
  }
  const typeParameters = (signature as { typeParameters?: readonly unknown[] }).typeParameters;
  if (Array.isArray(typeParameters)) {
    mutable.typeParameters = typeParameters.map(handleString);
  }
  const parameters = (signature as { parameters?: readonly unknown[] }).parameters;
  if (Array.isArray(parameters)) {
    mutable.parameters = parameters.map(handleString);
  }
  const thisParameter = (signature as { thisParameter?: unknown }).thisParameter;
  if (thisParameter != null) {
    mutable.thisParameter = handleString(thisParameter);
  }
  const target = (signature as { target?: unknown }).target;
  if (target != null) {
    mutable.target = handleString(target);
  }
}

function handleString(value: unknown): string {
  return typeof value === "string" ? value : String(value);
}

function overlayTextFor(fileName: string, sourceText?: string): string | undefined {
  if (sourceText === undefined) {
    return undefined;
  }
  try {
    return readFileSync(fileName, "utf8") === sourceText ? undefined : sourceText;
  } catch {
    return sourceText;
  }
}

function statMtimeMs(fileName: string): number {
  try {
    return statSync(fileName).mtimeMs;
  } catch {
    return 0;
  }
}

function languageIdFor(fileName: string): string {
  if (fileName.endsWith(".tsx")) {
    return "typescriptreact";
  }
  if (fileName.endsWith(".jsx")) {
    return "javascriptreact";
  }
  if (fileName.endsWith(".js")) {
    return "javascript";
  }
  return "typescript";
}

function parseNodeHandle(
  value: string,
  sourceLengthForPath: (fileName: string) => number | undefined,
): CorsaNode | undefined {
  const [posText, secondText, thirdText, ...remainingParts] = value.split(".");
  const pos = Number(posText);
  const second = Number(secondText);
  if (!Number.isFinite(pos) || !Number.isFinite(second)) {
    return undefined;
  }
  const hasEndPosition = isFiniteNumberText(thirdText);
  // TypeScript 7.1 development builds key the handle by the declaring source
  // file: `<node index>.<syntax kind>.#<file id>.<path>`.
  const hasFileKey = isFileKeyText(thirdText);
  const fileName = (
    hasEndPosition || hasFileKey ? remainingParts : [thirdText, ...remainingParts]
  ).join(".");
  if (!fileName) {
    return undefined;
  }
  const end = hasEndPosition ? second : (sourceLengthForPath(fileName) ?? pos + 1);
  if (end < pos) {
    return undefined;
  }
  if (!hasEndPosition) {
    // Compact TypeScript 7 handle: `<node index>.<syntax kind>[.#<file id>].<path>`.
    // The parsed numbers identify the node but are not source offsets.
    return { id: value, fileName, pos, end, range: [pos, end], positionless: true };
  }
  return { id: value, fileName, pos, end, range: [pos, end] };
}

/**
 * Reports whether a node handle uses a compact TypeScript 7 wire format,
 * `<node index>.<syntax kind>.<path>` or, on TypeScript 7.1 development
 * builds, `<node index>.<syntax kind>.#<file id>.<path>`. Neither carries
 * source offsets.
 */
function isPositionlessNodeHandle(value: string): boolean {
  const [posText, secondText, thirdText] = value.split(".");
  return (
    isFiniteNumberText(posText) && isFiniteNumberText(secondText) && !isFiniteNumberText(thirdText)
  );
}

function isFileKeyText(text: string | undefined): boolean {
  return text !== undefined && /^#\d+$/.test(text);
}

function isFiniteNumberText(text: string | undefined): boolean {
  return text !== undefined && text !== "" && Number.isFinite(Number(text));
}

function isRecoverableTransportError(error: unknown): boolean {
  const message = errorMessage(error);
  return (
    message.includes("process is closed:") ||
    message.includes("Broken pipe") ||
    message.includes("EPIPE") ||
    message.includes("failed to fill whole buffer") ||
    message.includes("msgpack worker") ||
    message.includes("msgpack stdin") ||
    message.includes("msgpack stdout") ||
    message.includes("jsonrpc reader") ||
    message.includes("jsonrpc writer") ||
    message.includes("jsonrpc connection")
  );
}

function isMissingTypeHandleError(error: unknown): boolean {
  const message = errorMessage(error);
  return (
    message.includes("not found in snapshot registry") ||
    message.includes("empty type handle") ||
    message.includes("empty signature handle")
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readFileOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
