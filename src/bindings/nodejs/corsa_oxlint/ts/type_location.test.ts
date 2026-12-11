import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { createTypeChecker } from "./checker";
import { OxlintUtils } from "./oxlint_utils";
import { SignatureKind } from "./types";
import { RuleTester } from "./rule_tester";
import { integrationCase as resolveIntegrationCase, resolvedRealCorsaBinary } from "./test_support";

const workspaceRoot = resolve(import.meta.dirname, "../../../../..");
const realCorsaBinary = resolvedRealCorsaBinary() ?? "";
const executableSuffix = process.platform === "win32" ? ".exe" : "";
const mockBinary = resolve(workspaceRoot, `target/debug/mock_corsa${executableSuffix}`);
const integrationCase = resolveIntegrationCase();

describe("corsa oxlint type locations", () => {
  integrationCase("resolves types from declaration wrapper nodes", () => {
    const seen: Record<string, string | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "wrapper-node-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise wrapper node type lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          TSPropertySignature(node: any) {
            if (node.key?.name !== "label") {
              return;
            }
            const fromNode = checker.getTypeAtLocation(node);
            const fromKey = checker.getTypeAtLocation(node.key);
            seen.propertyFromNode = fromNode ? checker.typeToString(fromNode) : undefined;
            seen.propertyFromKey = fromKey ? checker.typeToString(fromKey) : undefined;
          },
          ClassDeclaration(node: any) {
            if (node.id?.name !== "ChildClass") {
              return;
            }
            const fromNode = checker.getTypeAtLocation(node);
            const fromId = checker.getTypeAtLocation(node.id);
            seen.classFromNode = fromNode ? checker.typeToString(fromNode) : undefined;
            seen.classFromId = fromId ? checker.typeToString(fromId) : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("wrapper-node-types", rule as any, {
      valid: [
        {
          code: ["interface Demo {", "  readonly label: string;", "}", "class ChildClass {}"].join(
            "\n",
          ),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.propertyFromNode).toBe("string");
    expect(seen.propertyFromNode).toBe(seen.propertyFromKey);
    expect(seen.classFromNode).toBeDefined();
    expect(seen.classFromNode).not.toBe("any");
    expect(seen.classFromNode).toBe(seen.classFromId);
  });

  integrationCase("exposes symbols for class declaration types", () => {
    const seen: Record<string, string | null> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "class-declaration-type-symbols",
      meta: {
        type: "problem",
        docs: {
          description: "exercise class declaration type symbol lookup",
          requiresTypeChecking: true,
        },
        messages: { unexpected: "unexpected" },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          ClassDeclaration(node: any) {
            const name = node.id?.name;
            const type = services.getTypeAtLocation(node);
            if (name) {
              seen[name] = type ? (checker.getSymbolOfType(type)?.name ?? null) : null;
            }
          },
        };
      },
    });

    new RuleTester().run("class-declaration-type-symbols", rule as any, {
      valid: [{ code: "class Base {}\nclass Derived extends Base {}\n" }],
      invalid: [],
    });

    expect(seen).toEqual({ Base: "Base", Derived: "Derived" });
  });

  integrationCase("exposes symbols for class body types and their bases", () => {
    const seen: Record<
      string,
      {
        readonly text: string;
        readonly symbol: string | null;
        readonly bases: readonly { readonly text: string; readonly symbol: string | null }[];
      }
    > = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "class-body-type-symbols",
      meta: {
        type: "problem",
        docs: {
          description: "exercise class body type and base symbol lookup",
          requiresTypeChecking: true,
        },
        messages: { unexpected: "unexpected" },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          ClassBody(node: any) {
            const name = node.parent?.id?.name;
            const type = services.getTypeAtLocation(node);
            if (name && type) {
              seen[name] = {
                text: checker.typeToString(type),
                symbol: checker.getSymbolOfType(type)?.name ?? null,
                bases: checker.getBaseTypes(type).map((base: any) => ({
                  text: checker.typeToString(base),
                  symbol: checker.getSymbolOfType(base)?.name ?? null,
                })),
              };
            }
          },
        };
      },
    });

    new RuleTester().run("class-body-type-symbols", rule as any, {
      valid: [{ code: "class Base {}\nclass Derived extends Base {}\n" }],
      invalid: [],
    });

    expect(seen).toEqual({
      Base: { text: "Base", symbol: "Base", bases: [] },
      Derived: {
        text: "Derived",
        symbol: "Derived",
        bases: [{ text: "Base", symbol: "Base" }],
      },
    });
  });

  integrationCase("resolves declared types for type reference nodes", () => {
    const seen: {
      readonly name: string;
      readonly whole?: string;
      readonly inner?: string;
      readonly declared?: string;
    }[] = [];
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "type-reference-node-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise type reference type lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          TSTypeReference(node: any) {
            if (node.typeName?.type !== "Identifier") {
              return;
            }
            const whole = checker.getTypeAtLocation(node);
            const inner = checker.getTypeAtLocation(node.typeName);
            const symbol = checker.getSymbolAtLocation(node.typeName);
            const declared = symbol
              ? (checker.getDeclaredTypeOfSymbol(symbol) ?? checker.getTypeOfSymbol(symbol))
              : undefined;
            seen.push({
              name: node.typeName.name,
              whole: whole ? checker.typeToString(whole) : undefined,
              inner: inner ? checker.typeToString(inner) : undefined,
              declared: declared ? checker.typeToString(declared) : undefined,
            });
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("type-reference-node-types", rule as any, {
      valid: [
        {
          code: [
            "class Foo {",
            '  readonly name: string = "";',
            "}",
            "interface IBar {",
            "  id: number;",
            "}",
            "interface Props {",
            "  foo: Foo;",
            "  bar: IBar;",
            "}",
            "function takesFoo(value: Foo): Foo {",
            "  return value;",
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen).toEqual([
      { name: "Foo", whole: "Foo", inner: "Foo", declared: "Foo" },
      { name: "IBar", whole: "IBar", inner: "IBar", declared: "IBar" },
      { name: "Foo", whole: "Foo", inner: "Foo", declared: "Foo" },
      { name: "Foo", whole: "Foo", inner: "Foo", declared: "Foo" },
    ]);
  });

  integrationCase("returns constraints for bounded type parameters", () => {
    const seen: Record<string, string | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "bounded-type-parameter-constraints",
      meta: {
        type: "problem",
        docs: {
          description: "exercise type parameter constraint lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          TSTypeParameter(node: any) {
            const name = node.name?.name ?? node.name;
            if (name !== "TBound") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            const constraint = type ? checker.getConstraintOfType(type) : undefined;
            seen.declaration = constraint ? checker.typeToString(constraint) : undefined;
          },
          Identifier(node: any) {
            if (node.name !== "boundParam") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            const constraint = type ? checker.getConstraintOfType(type) : undefined;
            seen.usage = constraint ? checker.typeToString(constraint) : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("bounded-type-parameter-constraints", rule as any, {
      valid: [
        {
          code: [
            "class Foo {}",
            "function withBound<TBound extends Foo>(boundParam: TBound): TBound {",
            "  return boundParam;",
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.declaration).toBe("Foo");
    expect(seen.usage).toBe("Foo");
  });

  integrationCase("uses lookup position for repeated type parameter constraints", () => {
    const seen: Record<
      string,
      { readonly text: string; readonly args: readonly string[] } | undefined
    > = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "repeated-type-parameter-constraints",
      meta: {
        type: "problem",
        docs: {
          description: "exercise repeated type parameter constraint lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          Identifier(node: any) {
            if (node.name !== "outerUse" && node.name !== "innerUse") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            const constraint = type ? checker.getConstraintOfType(type) : undefined;
            seen[node.name] = constraint
              ? {
                  text: checker.typeToString(constraint),
                  args: checker
                    .getTypeArguments(constraint)
                    .map((argument) => checker.typeToString(argument)),
                }
              : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("repeated-type-parameter-constraints", rule as any, {
      valid: [
        {
          code: [
            "class OuterConstraint {}",
            "class InnerConstraint {}",
            "class Box<T> {}",
            "function outer<T extends OuterConstraint>(outerParam: T): T {",
            "  const outerUse = outerParam;",
            "  function inner<T extends Box<InnerConstraint>>(innerParam: T): T {",
            "    const innerUse = innerParam;",
            "    return innerUse;",
            "  }",
            "  inner(outerParam as any);",
            "  return outerUse;",
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.outerUse?.text).toBe("OuterConstraint");
    expect(seen.outerUse?.args).toEqual([]);
    expect(seen.innerUse?.text).toBe("Box<InnerConstraint>");
    expect(seen.innerUse?.args).toEqual(["InnerConstraint"]);
  });

  integrationCase("resolves types from wrapper-like AST nodes", () => {
    const seen: Record<string, string | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "wrapper-like-node-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise wrapper-like node type lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          ClassBody(node: any) {
            const header = context.sourceCode.text.slice(0, node.range[0]);
            const className = header.match(/\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)[^{]*$/)?.[1];
            if (className !== "Foo") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen.classBody = type ? checker.typeToString(type) : undefined;
          },
          PropertyDefinition(node: any) {
            if (node.key?.name !== "classField") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen.classField = type ? checker.typeToString(type) : undefined;
          },
          TSParameterProperty(node: any) {
            if (node.parameter?.name !== "paramProp") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen.paramProp = type ? checker.typeToString(type) : undefined;
          },
          MethodDefinition(node: any) {
            if (node.kind !== "constructor") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen.constructorType = type ? checker.typeToString(type) : undefined;
          },
          TSAbstractMethodDefinition(node: any) {
            if (node.key?.name !== "sound") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen.abstractMethod = type ? checker.typeToString(type) : undefined;
          },
          TSAsExpression(node: any) {
            if (node.typeAnnotation?.typeName?.name !== "Bar") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen.asCast = type ? checker.typeToString(type) : undefined;
          },
          TSTypeAssertion(node: any) {
            const type = checker.getTypeAtLocation(node);
            seen.oldCast = type ? checker.typeToString(type) : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("wrapper-like-node-types", rule as any, {
      valid: [
        {
          code: [
            "abstract class Animal {",
            "  abstract sound(): string;",
            "}",
            "class Foo {",
            "  readonly classField: number = 0;",
            "  constructor(public readonly paramProp: boolean) {}",
            "  method(arg: string): void {}",
            "}",
            "class Bar {}",
            "const asCast = {} as Bar;",
            "const oldCast = <Bar>({} as any);",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.classBody).toBe("Foo");
    expect(seen.classField).toBe("number");
    expect(seen.paramProp).toBe("boolean");
    expect(seen.constructorType).toBeDefined();
    expect(seen.constructorType).not.toBe("any");
    expect(seen.abstractMethod).toBe("() => string");
    expect(seen.asCast).toBe("Bar");
    expect(seen.oldCast).toBe("Bar");
  });

  integrationCase("resolves static member expression types from the property", () => {
    const seen: Record<string, string | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "static-member-expression-type",
      meta: {
        type: "problem",
        docs: {
          description: "exercise static member expression type lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          MemberExpression(node: any) {
            if (node.property?.name !== "STATIC_FIELD") {
              return;
            }
            const whole = checker.getTypeAtLocation(node);
            const property = checker.getTypeAtLocation(node.property);
            const object = checker.getTypeAtLocation(node.object);
            seen.whole = whole ? checker.typeToString(whole) : undefined;
            seen.property = property ? checker.typeToString(property) : undefined;
            seen.object = object ? checker.typeToString(object) : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("static-member-expression-type", rule as any, {
      valid: [
        {
          code: [
            "class Foo {",
            '  static STATIC_FIELD: string = "x";',
            "}",
            "const sUse = Foo.STATIC_FIELD;",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.whole).toBe("string");
    expect(seen.property).toBe("string");
    expect(seen.object).toBe("typeof Foo");
  });

  integrationCase("resolves overloaded call expression return types from arguments", () => {
    const seen: Record<string, string | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "overloaded-call-expression-type",
      meta: {
        type: "problem",
        docs: {
          description: "exercise argument-aware call expression type lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          CallExpression(node: any) {
            if (node.callee?.name !== "choose") {
              return;
            }
            const argument = node.arguments?.[0];
            const key = typeof argument?.value === "number" ? "number" : "string";
            const type = checker.getTypeAtLocation(node);
            seen[key] = type ? checker.typeToString(type) : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("overloaded-call-expression-type", rule as any, {
      valid: [
        {
          code: [
            "function choose(value: string): string;",
            "function choose(value: number): number;",
            "function choose(value: string | number): string | number {",
            "  return value;",
            "}",
            "const text = choose('x');",
            "const count = choose(1);",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.string).toBe("string");
    expect(seen.number).toBe("number");
  });

  integrationCase("resolves compound expression nodes to their own types", () => {
    const seen: Record<string, string | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "compound-expression-node-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise compound expression type lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          CallExpression(node: any) {
            if (node.callee?.type !== "Identifier" || node.callee.name !== "probe") {
              return;
            }
            const argument = node.arguments?.[0];
            if (!argument) {
              return;
            }
            const type = services.getTypeAtLocation(argument);
            seen[context.sourceCode.getText(argument)] = type
              ? checker.typeToString(type)
              : undefined;
          },
        };
      },
    });

    const tester = new RuleTester({ languageOptions: { sourceType: "module" } });
    tester.run("compound-expression-node-types", rule as any, {
      valid: [
        {
          code: [
            "class Target { marker = 1; }",
            "class Holder {",
            "  plain: Target = new Target();",
            "  method(): Target { return new Target(); }",
            "}",
            "function make(): Target { return new Target(); }",
            "function probe(_value: unknown): void {}",
            "const holder = new Holder();",
            "const targets = [new Target()];",
            "const keyed: Record<string, Target> = { value: new Target() };",
            "const flag = Math.random() > 0.5;",
            "const pending = Promise.resolve(new Target());",
            "async function main(): Promise<void> {",
            "  probe(holder);",
            "  probe(holder.plain);",
            "  probe(holder.method());",
            "  probe(make());",
            "  probe(targets[0]);",
            '  probe(keyed["value"]);',
            "  probe(flag ? holder.plain : make());",
            "  probe(await pending);",
            "}",
            "void main;",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen).toEqual({
      holder: "Holder",
      "holder.plain": "Target",
      "holder.method()": "Target",
      "make()": "Target",
      "targets[0]": "Target",
      'keyed["value"]': "Target",
      "flag ? holder.plain : make()": "Target",
      "await pending": "Target",
    });
  });

  integrationCase(
    "resolves expression result types for indexed, non-null, overload, and generic calls",
    () => {
      const seen: Record<string, { readonly checker?: string; readonly services?: string }> = {};
      const expected: Record<string, string> = {
        target: "Target",
        "holder.plain": "Target",
        "make()": "Target",
        "targets[0]": "Target",
        "grid[0][1]": "Target",
        'record["x"]': "Plain",
        'byType("s")': "Target",
        "byType(1)": "Plain",
        "byArity()": "Target",
        "byArity(1)": "Plain",
        'classRegistry["x"]': "Plain",
        'stringRegistry["x"]': "Plain",
        "numberRegistry[0]": "Plain",
        "targets[index]": "Target",
        "grid[index][0]": "Target",
        "tuple[index]": "Plain | Target",
        "record[key]": "Plain",
        "maybe()!": "Target",
        "targets[0]!": "Target",
        'byLiteral("a")': "Target",
        'byLiteral("b")': "Plain",
        'byLiteralReversed("a")': "Target",
        'byLiteralReversed("b")': "Plain",
        "identity(target)": "Target",
      };
      const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
      const rule = createRule({
        name: "expression-result-types",
        meta: {
          type: "problem",
          docs: {
            description: "exercise expression result type lookup parity",
            requiresTypeChecking: true,
          },
          messages: {
            unexpected: "unexpected",
          },
          schema: [],
        },
        defaultOptions: [],
        create(context: any) {
          const services = OxlintUtils.getParserServices(context);
          const checker = services.program.getTypeChecker();
          return {
            CallExpression(node: any) {
              if (node.callee?.type !== "Identifier" || node.callee.name !== "probe") {
                return;
              }
              const argument = node.arguments?.[0];
              if (!argument) {
                return;
              }
              const source = context.sourceCode.getText(argument);
              const checkerType = checker.getTypeAtLocation(argument);
              const servicesType = services.getTypeAtLocation(argument);
              seen[source] = {
                checker: checkerType ? checker.typeToString(checkerType) : undefined,
                services: servicesType ? checker.typeToString(servicesType) : undefined,
              };
            },
          };
        },
      });

      const tester = new RuleTester({ languageOptions: { sourceType: "module" } });
      tester.run("expression-result-types", rule as any, {
        valid: [
          {
            code: [
              "class Target { marker = 1; }",
              "class Plain { other = 2; }",
              "class Holder { plain: Target = new Target(); }",
              "class ClassRegistry { [key: string]: Plain; }",
              "interface StringRegistry { [key: string]: Plain; }",
              "interface NumberRegistry { [index: number]: Plain; }",
              "function make(): Target { return new Target(); }",
              "function maybe(): Target | undefined { return new Target(); }",
              'function byLiteral(kind: "a"): Target;',
              'function byLiteral(kind: "b"): Plain;',
              "function byLiteral(kind: string): Target | Plain {",
              '  return kind === "a" ? new Target() : new Plain();',
              "}",
              'function byLiteralReversed(kind: "b"): Plain;',
              'function byLiteralReversed(kind: "a"): Target;',
              "function byLiteralReversed(kind: string): Target | Plain {",
              '  return kind === "a" ? new Target() : new Plain();',
              "}",
              "function byType(kind: string): Target;",
              "function byType(kind: number): Plain;",
              "function byType(kind: string | number): Target | Plain {",
              '  return typeof kind === "string" ? new Target() : new Plain();',
              "}",
              "function byArity(): Target;",
              "function byArity(count: number): Plain;",
              "function byArity(count?: number): Target | Plain {",
              "  return count === undefined ? new Target() : new Plain();",
              "}",
              "function identity<T>(value: T): T { return value; }",
              "function probe(_value: unknown): void {}",
              "const target = new Target();",
              "const holder = new Holder();",
              "const targets = [new Target()];",
              "declare const grid: Target[][];",
              "declare const tuple: readonly [Target, Plain];",
              "declare const index: number;",
              "declare const key: string;",
              "declare const classRegistry: ClassRegistry;",
              "declare const stringRegistry: StringRegistry;",
              "declare const numberRegistry: NumberRegistry;",
              "declare const record: Record<string, Plain>;",
              "probe(target);",
              "probe(holder.plain);",
              "probe(make());",
              "probe(targets[0]);",
              "probe(grid[0][1]);",
              'probe(record["x"]);',
              'probe(byType("s"));',
              "probe(byType(1));",
              "probe(byArity());",
              "probe(byArity(1));",
              'probe(classRegistry["x"]);',
              'probe(stringRegistry["x"]);',
              "probe(numberRegistry[0]);",
              "probe(targets[index]);",
              "probe(grid[index][0]);",
              "probe(tuple[index]);",
              "probe(record[key]);",
              "probe(maybe()!);",
              "probe(targets[0]!);",
              'probe(byLiteral("a"));',
              'probe(byLiteral("b"));',
              'probe(byLiteralReversed("a"));',
              'probe(byLiteralReversed("b"));',
              "probe(identity(target));",
            ].join("\n"),
            settings: {
              corsaOxlint: {
                parserOptions: {
                  corsa: {
                    executable: realCorsaBinary,
                    mode: "jsonrpc",
                  },
                },
              },
            },
          },
        ],
        invalid: [],
      });

      expect(seen).toEqual(
        Object.fromEntries(
          Object.entries(expected).map(([source, type]) => [
            source,
            { checker: type, services: type },
          ]),
        ),
      );
    },
  );

  integrationCase("resolves modified property definition nodes to their declared types", () => {
    const seen: Record<string, { readonly node?: string; readonly key?: string }> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "modified-property-definition-node-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise property definition type lookup with modifiers",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          PropertyDefinition(node: any) {
            const name = node.key?.name;
            if (!name) {
              return;
            }
            const nodeType = services.getTypeAtLocation(node);
            const keyType = services.getTypeAtLocation(node.key);
            seen[name] = {
              node: nodeType ? checker.typeToString(nodeType) : undefined,
              key: keyType ? checker.typeToString(keyType) : undefined,
            };
          },
        };
      },
    });

    const tester = new RuleTester({ languageOptions: { sourceType: "module" } });
    tester.run("modified-property-definition-node-types", rule as any, {
      valid: [
        {
          code: [
            "class Target {}",
            "class Holder {",
            "  plain: Target = new Target();",
            "  definite!: Target;",
            "  optional?: Target;",
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen).toEqual({
      plain: { node: "Target", key: "Target" },
      definite: { node: "Target", key: "Target" },
      optional: { node: "Target | undefined", key: "Target | undefined" },
    });
  });

  integrationCase("resolves composite type annotation nodes to instantiated types", () => {
    const seen: Record<string, { readonly annotation?: string; readonly property?: string }> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "composite-type-annotation-node-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise composite type annotation lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          PropertyDefinition(node: any) {
            const name = node.key?.name;
            const annotation = node.typeAnnotation?.typeAnnotation;
            if (!name || !annotation) {
              return;
            }
            const annotationType = services.getTypeAtLocation(annotation);
            const propertyType = services.getTypeAtLocation(node);
            seen[name] = {
              annotation: annotationType ? checker.typeToString(annotationType) : undefined,
              property: propertyType ? checker.typeToString(propertyType) : undefined,
            };
          },
        };
      },
    });

    const tester = new RuleTester({ languageOptions: { sourceType: "module" } });
    tester.run("composite-type-annotation-node-types", rule as any, {
      valid: [
        {
          code: [
            "class Target { marker = 1; }",
            "class Holder {",
            "  plain: Target = new Target();",
            "  list: Target[] = [];",
            "  pair: [Target, Target] = [new Target(), new Target()];",
            "  union: Target | undefined = undefined;",
            '  intersection: Target & { extra: string } = Object.assign(new Target(), { extra: "" });',
            "  wrapped: Readonly<Target> = new Target();",
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen).toEqual({
      plain: { annotation: "Target", property: "Target" },
      list: { annotation: "Target[]", property: "Target[]" },
      pair: { annotation: "[Target, Target]", property: "[Target, Target]" },
      union: { annotation: "Target | undefined", property: "Target | undefined" },
      intersection: {
        annotation: "Target & { extra: string; }",
        property: "Target & { extra: string; }",
      },
      wrapped: { annotation: "Readonly<Target>", property: "Readonly<Target>" },
    });
  });

  integrationCase("falls back for instantiated generic base types", () => {
    const seen: Record<string, readonly string[] | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "generic-base-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise generic base type fallback lookups",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          TSPropertySignature(node: any) {
            if (node.key?.name !== "pet") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen.pet = type
              ? checker.getBaseTypes(type).map((base) => checker.typeToString(base))
              : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("generic-base-types", rule as any, {
      valid: [
        {
          code: [
            "class Animal {}",
            "class Dog<T extends string> extends Animal {",
            "  readonly breed!: T;",
            "}",
            "interface Container {",
            '  pet: Dog<"corgi">;',
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.pet).toEqual(["Animal"]);
  });

  integrationCase("falls back for constructor and intersection base types", () => {
    const seen: Record<string, readonly string[] | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "non-instance-base-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise non-instance base type fallback lookups",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          VariableDeclarator(node: any) {
            if (node.id?.name !== "ctor") {
              return;
            }
            const type = checker.getTypeAtLocation(node.id);
            seen.constructorBases = type
              ? checker.getBaseTypes(type).map((base) => checker.typeToString(base))
              : undefined;
          },
          ClassDeclaration(node: any) {
            if (node.id?.name !== "MixedFoo") {
              return;
            }
            const type = checker.getTypeAtLocation(node.id);
            const directBases = type ? checker.getBaseTypes(type) : [];
            seen.mixedBases = directBases.map((base) => checker.typeToString(base));
            seen.intersectionBases = directBases.flatMap((base) =>
              checker.getBaseTypes(base).map((nestedBase) => checker.typeToString(nestedBase)),
            );
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("non-instance-base-types", rule as any, {
      valid: [
        {
          code: [
            "class Animal {}",
            "class Dog extends Animal {}",
            "const ctor = Dog;",
            "function Mixin<T extends new (...args: any[]) => {}>(Base: T) {",
            "  return class extends Base {",
            "    readonly mixed = true;",
            "  };",
            "}",
            "class MixedFoo extends Mixin(Animal) {}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.constructorBases).toContain("Animal");
    expect(seen.mixedBases?.[0]).toContain("Animal");
    expect(seen.intersectionBases).toContain("Animal");
  });

  integrationCase("preserves constructor union and intersection instance types", () => {
    const seen: Record<string, unknown> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "compound-constructor-instance-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise compound constructor fallback lookups",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          NewExpression(node: any) {
            const sourceText = context.sourceCode.text.slice(node.range[0], node.range[1]);
            const key = sourceText.includes("UnionCtor") ? "union" : "intersection";
            const type = checker.getTypeAtLocation(node);
            seen[key] = type
              ? {
                  text: checker.typeToString(type),
                  parts: checker.getTypesOfType(type).map((part) => checker.typeToString(part)),
                  isIntersection: checker.isIntersectionType(type),
                  isUnion: checker.isUnionType(type),
                }
              : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("compound-constructor-instance-types", rule as any, {
      valid: [
        {
          code: [
            "class Dog { readonly dog = true; }",
            "class Cat { readonly cat = true; }",
            "declare const UnionCtor: typeof Dog | typeof Cat;",
            "declare const IntersectionCtor: typeof Dog & typeof Cat;",
            "new UnionCtor();",
            "new IntersectionCtor();",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.union).toMatchObject({
      isUnion: true,
      parts: expect.arrayContaining(["Dog", "Cat"]),
    });
    expect(seen.intersection).toMatchObject({
      isIntersection: true,
      parts: expect.arrayContaining(["Dog", "Cat"]),
    });
  });

  integrationCase("resolves qualified constructor class names in their namespace scope", () => {
    const seen: Record<string, readonly string[] | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "qualified-constructor-base-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise qualified constructor fallback lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          VariableDeclarator(node: any) {
            if (node.id?.name !== "qualifiedCtor") {
              return;
            }
            const type = checker.getTypeAtLocation(node.id);
            seen.bases = type
              ? checker.getBaseTypes(type).map((base) => checker.typeToString(base))
              : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("qualified-constructor-base-types", rule as any, {
      valid: [
        {
          code: [
            "class Widget {}",
            "namespace Models {",
            "  export class Base {}",
            "  export class Widget extends Base {}",
            "}",
            "const qualifiedCtor = Models.Widget;",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.bases).toEqual(["Base"]);
  });

  integrationCase("returns immediate instance type for superclass constructor types", () => {
    const seen: Record<string, { readonly name: string; readonly bases: readonly string[] }> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "superclass-constructor-base-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise superclass constructor type fallback lookups",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          ClassDeclaration(node: any) {
            const className = node.id?.name;
            if (!className || !node.superClass) {
              return;
            }
            const superType = checker.getTypeAtLocation(node.superClass);
            if (!superType) {
              return;
            }
            seen[className] = {
              name: checker.typeToString(superType),
              bases: checker.getBaseTypes(superType).map((base) => checker.typeToString(base)),
            };
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("superclass-constructor-base-types", rule as any, {
      valid: [
        {
          code: [
            "class Animal {}",
            "class Dog extends Animal {}",
            "class GoldenRetriever extends Dog {}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.Dog?.name).toBe("typeof Animal");
    expect(seen.Dog?.bases).toContain("Animal");
    expect(seen.GoldenRetriever?.name).toBe("typeof Dog");
    expect(seen.GoldenRetriever?.bases[0]).toBe("Dog");
  });

  integrationCase("resolves symbol and node handles exposed by signatures and types", () => {
    const seen: Record<string, unknown> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "symbol-handle-resolution",
      meta: {
        type: "problem",
        docs: {
          description: "exercise symbol and node handle resolution",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          NewExpression(node: any) {
            if (node.callee?.name !== "Construct") {
              return;
            }
            const onNode = checker.getTypeAtLocation(node);
            const type = checker.getTypeAtLocation(node.callee);
            if (!type) {
              return;
            }
            seen.newExpressionType = onNode ? checker.typeToString(onNode) : undefined;
            const signature = checker.getSignaturesOfType(type, 1)[0];
            seen.parameterNames = signature?.parameters.map(
              (id) => checker.getSymbolById(id)?.name,
            );
            const symbol = type.symbol ? checker.getSymbol(type.symbol) : undefined;
            seen.typeSymbolName = symbol?.name;
            const declarationNode = symbol?.valueDeclaration
              ? checker.getNode(symbol.valueDeclaration)
              : undefined;
            seen.declarationText = declarationNode
              ? context.sourceCode.text.slice(declarationNode.pos, declarationNode.end)
              : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("symbol-handle-resolution", rule as any, {
      valid: [
        {
          code: [
            "type IDependable = { __d?: 1 };",
            "type IMixin = { __x?: 1 };",
            "/**",
            " * Represents a construct.",
            " */",
            "interface IConstruct extends IDependable {",
            "  /**",
            "   * The tree node.",
            "   */",
            "  readonly node: Node;",
            "  /**",
            "   * Applies one or more mixins to this construct.",
            "   *",
            "   * Mixins are applied in order. The list of constructs is captured at the",
            "   * start of the call, so constructs added by a mixin will not be visited.",
            "   *",
            "   * @param mixins The mixins to apply",
            "   * @returns This construct for chaining",
            "   */",
            "  with(...mixins: IMixin[]): IConstruct;",
            "}",
            "/**",
            " * Represents the construct node in the scope tree.",
            " */",
            "declare class Node {",
            "  private readonly host;",
            "  /**",
            "   * Separator used to delimit construct path components.",
            "   */",
            '  static readonly PATH_SEP = "/";',
            "  /**",
            "   * Returns the node associated with a construct.",
            "   * @param construct the construct",
            "   *",
            "   * @deprecated use `construct.node` instead",
            "   */",
            "  static of(construct: IConstruct): Node;",
            "  /**",
            "   * Returns the scope in which this construct is defined.",
            "   *",
            "   * The value is `undefined` at the root of the construct scope tree.",
            "   */",
            "  readonly scope?: IConstruct;",
            "  /**",
            "   * The id of this construct within the current scope.",
            "   *",
            "   * This is a scope-unique id. To obtain an app-unique id for this construct, use `addr`.",
            "   */",
            "  readonly id: string;",
            "  constructor(host: Construct, scope: IConstruct, id: string);",
            "}",
            "/**",
            " * Represents the building block of the construct graph.",
            " *",
            " * All constructs besides the root construct must be created within the scope of",
            " * another construct.",
            " */",
            "declare class Construct implements IConstruct {",
            "  /**",
            "   * Checks if `x` is a construct.",
            "   *",
            "   * Use this method instead of `instanceof` to properly detect `Construct`",
            "   * instances, even when the construct library is symlinked.",
            "   */",
            "  static isConstruct(x: any): x is Construct;",
            "  /**",
            "   * The tree node.",
            "   */",
            "  readonly node: Node;",
            "  /**",
            "   * Creates a new construct node.",
            "   *",
            "   * @param scope The scope in which to define this construct",
            "   * @param id The scoped construct ID. Must be unique amongst siblings. If",
            "   * the ID includes a path separator (`/`), then it will be replaced by double",
            "   * dash `--`.",
            "   */",
            "  constructor(scope: Construct, id: string);",
            "  /**",
            "   * Applies one or more mixins to this construct.",
            "   */",
            "  with(...mixins: IMixin[]): IConstruct;",
            "  /**",
            "   * Returns a string representation of this construct.",
            "   */",
            "  toString(): string;",
            "}",
            "declare const scope: Construct;",
            'new Construct(scope, "x");',
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.parameterNames).toEqual(["scope", "id"]);
    expect(seen.newExpressionType).toBe("Construct");
    expect(seen.typeSymbolName).toBe("Construct");
    expect(seen.declarationText).toContain("class Construct");
  });

  integrationCase("resolves constructor parameter type texts from dependency declarations", () => {
    const workspace = mkdtempSync(resolve(tmpdir(), "corsa-oxlint-external-symbols-"));
    const depDir = resolve(workspace, "node_modules", "external-dep");
    const srcDir = resolve(workspace, "src");
    mkdirSync(depDir, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      resolve(depDir, "package.json"),
      JSON.stringify({ name: "external-dep", version: "1.0.0", types: "index.d.ts" }),
    );
    writeFileSync(
      resolve(depDir, "index.d.ts"),
      [
        "export interface IConstruct {",
        "  readonly node: unknown;",
        "}",
        "export interface StackProps {",
        "  readonly stackName?: string;",
        "}",
        "export interface ITaggable {",
        "  readonly tags: unknown;",
        "}",
        "/**",
        " * Represents the building block of the construct graph.",
        " *",
        " * All constructs besides the root construct must be created within the scope of",
        " * another construct.",
        " */",
        "export declare class Construct implements IConstruct {",
        "  readonly node: unknown;",
        "  constructor(scope: Construct, id: string);",
        "}",
        "/**",
        " * A root construct which represents a single CloudFormation stack.",
        " */",
        "export declare class Stack extends Construct implements ITaggable {",
        "  /**",
        "   * Uses non-ASCII punctuation before the constructor: “ ”",
        "   */",
        "  /**",
        "   * Tags to be applied to the stack.",
        "   */",
        "  readonly tags: unknown;",
        "  private readonly _logicalIds;",
        "  private readonly _stackDependencies;",
        "  private readonly _missingContext;",
        "  private readonly _stackName;",
        "  /**",
        "   * Creates a new stack.",
        "   *",
        "   * @param scope Parent of this stack, usually an `App` or a `Stage`, but could be any construct.",
        "   * @param id The construct ID of this stack. If `stackName` is not explicitly",
        "   * defined, this id (and any parent IDs) will be used to determine the",
        "   * physical ID of the stack.",
        "   * @param props Stack properties.",
        "   */",
        "  constructor(scope?: Construct, id?: string, props?: StackProps);",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      resolve(workspace, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            module: "esnext",
            moduleResolution: "node",
            target: "es2022",
            strict: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
    );
    const filename = resolve(srcDir, "index.ts");
    const sourceText = [
      'import { Construct, Stack } from "external-dep";',
      "declare const scope: Construct;",
      'new Stack(scope, "x", { stackName: "demo" });',
    ].join("\n");
    writeFileSync(filename, sourceText);
    const checker = createTypeChecker({
      cwd: workspace,
      filename,
      sourceCode: { text: sourceText },
      settings: {
        corsaOxlint: {
          parserOptions: {
            project: "tsconfig.json",
            corsa: {
              executable: realCorsaBinary,
              cwd: workspace,
              mode: "jsonrpc",
            },
          },
        },
      },
    } as any);
    const constructIndex = sourceText.indexOf("Stack(scope");
    const callee = {
      fileName: filename,
      pos: constructIndex,
      end: constructIndex + "Stack".length,
      range: [constructIndex, constructIndex + "Stack".length] as const,
    };
    const constructType = checker.getTypeAtLocation(callee);
    expect(constructType ? checker.typeToString(constructType) : undefined).toBe("typeof Stack");
    const signature = constructType ? checker.getSignaturesOfType(constructType, 1)[0] : undefined;

    expect(signature?.parameters).toHaveLength(3);
    expect(signature?.parameterTypeTexts).toEqual([
      ["Construct | undefined"],
      ["string | undefined"],
      ["StackProps | undefined"],
    ]);
  });

  integrationCase("resolves imported constructor parameter symbols after non-ASCII JSDoc", () => {
    const workspace = mkdtempSync(resolve(tmpdir(), "corsa-oxlint-constructor-params-"));
    const depDir = resolve(workspace, "src");
    mkdirSync(depDir, { recursive: true });
    writeFileSync(
      resolve(workspace, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            module: "esnext",
            moduleResolution: "node",
            target: "es2022",
            strict: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
    );
    writeFileSync(
      resolve(depDir, "dep.ts"),
      [
        "export interface ThingProps {",
        "  readonly name?: string;",
        "}",
        "export abstract class Base {",
        "  /** doesn’t “one” – */",
        "  constructor(scope: unknown, id: string) {}",
        "}",
        "export class Thing extends Base {",
        "  /** doesn’t “one” – */",
        "  constructor(scope: unknown, id: string, props?: ThingProps) {",
        "    void props;",
        "    super(scope, id);",
        "  }",
        "}",
      ].join("\n"),
    );
    const filename = resolve(depDir, "index.ts");
    const sourceText = [
      'import { Thing } from "./dep";',
      "declare const scope: unknown;",
      'new Thing(scope, "id");',
    ].join("\n");
    writeFileSync(filename, sourceText);
    const checker = createTypeChecker({
      cwd: workspace,
      filename,
      sourceCode: { text: sourceText },
      settings: {
        corsaOxlint: {
          parserOptions: {
            project: "tsconfig.json",
            corsa: {
              executable: realCorsaBinary,
              cwd: workspace,
              mode: "jsonrpc",
            },
          },
        },
      },
    } as any);
    const calleeStart = sourceText.indexOf("Thing(");
    const callee = {
      fileName: filename,
      pos: calleeStart,
      end: calleeStart + "Thing".length,
      range: [calleeStart, calleeStart + "Thing".length] as const,
    };
    const constructType = checker.getTypeAtLocation(callee);
    const signature = constructType ? checker.getSignaturesOfType(constructType, 1)[0] : undefined;

    expect(signature?.parameterSymbols?.map((symbol) => symbol.name)).toEqual([
      "scope",
      "id",
      "props",
    ]);
    expect(signature?.parameters.map((id) => checker.getSymbolById(id)?.name)).toEqual([
      "scope",
      "id",
      "props",
    ]);
  });

  integrationCase(
    "resolves imported inherited constructor parameter symbols with non-ASCII JSDoc",
    () => {
      const workspace = mkdtempSync(resolve(tmpdir(), "corsa-oxlint-inherited-constructor-"));
      const depDir = resolve(workspace, "src");
      mkdirSync(depDir, { recursive: true });
      writeFileSync(
        resolve(workspace, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              module: "esnext",
              moduleResolution: "node",
              target: "es2022",
              strict: true,
            },
            include: ["src/**/*.ts"],
          },
          null,
          2,
        ),
      );
      writeFileSync(
        resolve(depDir, "dep.ts"),
        [
          "abstract class Base {",
          "  /** doesn't 'one' \"two\" – */",
          "  constructor() {}",
          "}",
          "export class Leaf extends Base {",
          "  /** doesn't 'one' \"two\" – */",
          "  constructor(public id: string) {",
          "    super();",
          "  }",
          "}",
        ].join("\n"),
      );
      const filename = resolve(depDir, "index.ts");
      const sourceText = ['import { Leaf } from "./dep";', 'new Leaf("x");'].join("\n");
      writeFileSync(filename, sourceText);
      const checker = createTypeChecker({
        cwd: workspace,
        filename,
        sourceCode: { text: sourceText },
        settings: {
          corsaOxlint: {
            parserOptions: {
              project: "tsconfig.json",
              corsa: {
                executable: realCorsaBinary,
                cwd: workspace,
                mode: "jsonrpc",
              },
            },
          },
        },
      } as any);
      const calleeStart = sourceText.indexOf("Leaf(");
      const callee = {
        fileName: filename,
        pos: calleeStart,
        end: calleeStart + "Leaf".length,
        range: [calleeStart, calleeStart + "Leaf".length] as const,
      };
      const constructType = checker.getTypeAtLocation(callee);
      const signature = constructType
        ? checker.getSignaturesOfType(constructType, 1)[0]
        : undefined;

      expect(signature?.parameterSymbols?.map((symbol) => symbol.name)).toEqual(["id"]);
      expect(signature?.parameters.map((id) => checker.getSymbolById(id)?.name)).toEqual(["id"]);
    },
  );

  integrationCase("resolves non-ASCII constructor parameter symbols", () => {
    const workspace = mkdtempSync(resolve(tmpdir(), "corsa-oxlint-non-ascii-params-"));
    const srcDir = resolve(workspace, "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      resolve(workspace, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            module: "esnext",
            target: "es2022",
            strict: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
    );
    const filename = resolve(srcDir, "fixture.ts");
    const sourceText = [
      "class C {",
      "  constructor(",
      "    public name: string,",
      "    public 識別子: number,",
      "    public other: boolean,",
      "  ) {}",
      "}",
      'new C("a", 1, true);',
    ].join("\n");
    writeFileSync(filename, sourceText);
    const checker = createTypeChecker({
      cwd: workspace,
      filename,
      sourceCode: { text: sourceText },
      settings: {
        corsaOxlint: {
          parserOptions: {
            project: "tsconfig.json",
            corsa: {
              executable: realCorsaBinary,
              cwd: workspace,
              mode: "jsonrpc",
            },
          },
        },
      },
    } as any);
    const calleeStart = sourceText.indexOf("C(", sourceText.indexOf("new C"));
    const callee = {
      fileName: filename,
      pos: calleeStart,
      end: calleeStart + "C".length,
      range: [calleeStart, calleeStart + "C".length] as const,
    };
    const constructType = checker.getTypeAtLocation(callee);
    const signature = constructType ? checker.getSignaturesOfType(constructType, 1)[0] : undefined;

    expect(signature?.parameterSymbols?.map((symbol) => symbol.name)).toEqual([
      "name",
      "識別子",
      "other",
    ]);
    expect(signature?.parameters.map((id) => checker.getSymbolById(id)?.name)).toEqual([
      "name",
      "識別子",
      "other",
    ]);
  });

  integrationCase("resolves the symbol type at a location instead of the node type", () => {
    const seen: Record<string, string | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "symbol-type-at-location",
      meta: {
        type: "problem",
        docs: {
          description: "exercise getTypeOfSymbolAtLocation",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          ClassDeclaration(node: any) {
            const type = checker.getTypeAtLocation(node);
            if (!type) {
              return;
            }
            const property = checker
              .getPropertiesOfType(type)
              .find((symbol) => symbol.name === "myProp");
            if (!property) {
              return;
            }
            const atLocation = checker.getTypeOfSymbolAtLocation(property, node);
            const ofSymbol = checker.getTypeOfSymbol(property);
            if (!atLocation || !ofSymbol) {
              return;
            }
            seen.atLocation = checker.typeToString(atLocation);
            seen.ofSymbol = checker.typeToString(ofSymbol);
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("symbol-type-at-location", rule as any, {
      valid: [
        {
          code: [
            "interface MyPropType {",
            "  x: string;",
            "}",
            "class SomeClass {",
            '  myProp: MyPropType = { x: "" };',
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.atLocation).toBe("MyPropType");
    expect(seen.ofSymbol).toBe("MyPropType");
  });

  /**
   * Issue #440: on a stable TypeScript 7 runtime `getTypesOfType` threw
   * `empty project ID for type handle <n>` for every union shape, because the
   * request never named the project that issued the type handle. An escaping
   * throw also dropped every diagnostic for the file, including ones from
   * unrelated AST-only rules.
   */
  integrationCase("enumerates union members for every union shape", () => {
    const seen: Record<string, readonly string[]> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "union-members",
      meta: {
        type: "problem",
        docs: { description: "exercise union member enumeration", requiresTypeChecking: true },
        messages: { unexpected: "unexpected" },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          TSPropertySignature(node: any) {
            const type = checker.getTypeAtLocation(node);
            if (!type || !checker.isUnionType(type)) {
              return;
            }
            seen[node.key.name] = checker
              .getTypesOfType(type)
              .map((member) => checker.typeToString(member));
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("union-members", rule as any, {
      valid: [
        {
          code: [
            "class Alpha {}",
            "export interface Shapes {",
            "  readonly optional?: Alpha;",
            "  readonly withNull: Alpha | null;",
            "  readonly primitives: string | number;",
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.optional).toEqual(expect.arrayContaining(["undefined", "Alpha"]));
    expect(seen.withNull).toEqual(expect.arrayContaining(["null", "Alpha"]));
    expect(seen.primitives).toEqual(expect.arrayContaining(["string", "number"]));
  });

  /**
   * Issue #491: rules need the same nullish-stripping route TypeScript exposes
   * before they can ask for properties shared by non-nullish union members.
   */
  integrationCase("exposes non-nullable union types to type-aware rules", () => {
    const seen: Record<
      string,
      {
        readonly accessorType: string;
        readonly nonNullableMembers: readonly string[];
        readonly nonNullableProperties: readonly string[];
        readonly originalProperties: readonly string[];
      }
    > = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "non-nullable-union-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise non-nullable type lookup",
          requiresTypeChecking: true,
        },
        messages: { unexpected: "unexpected" },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        const names = (type: any): readonly string[] =>
          checker.getPropertiesOfType(type).map((symbol: any) => symbol.name);
        return {
          CallExpression(node: any) {
            if (node.callee.type !== "Identifier" || node.callee.name !== "probe") {
              return;
            }
            const arg = node.arguments[0];
            const type = checker.getTypeAtLocation(arg);
            if (!type) {
              return;
            }
            const nonNullable = checker.getNonNullableType(type);
            if (!nonNullable) {
              return;
            }
            seen[context.sourceCode.getText(arg)] = {
              accessorType: typeof checker.getNonNullableType,
              nonNullableMembers: checker
                .getTypesOfType(nonNullable)
                .map((member: any) => checker.typeToString(member)),
              nonNullableProperties: names(nonNullable),
              originalProperties: names(type),
            };
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("non-nullable-union-types", rule as any, {
      valid: [
        {
          code: [
            "class Alpha {",
            "  shared = 1;",
            "  onlyAlpha = 2;",
            "}",
            "class Beta {",
            "  shared = 1;",
            "  onlyBeta = 2;",
            "}",
            "function probe(_value: unknown): void {}",
            "declare const required: Alpha | Beta;",
            "declare const optional: Alpha | Beta | undefined;",
            "declare const nullable: Alpha | Beta | null;",
            "declare const voidish: Alpha | Beta | void;",
            "probe(required);",
            "probe(optional);",
            "probe(nullable);",
            "probe(voidish);",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.required?.accessorType).toBe("function");
    expect(seen.required?.originalProperties).toEqual(["shared"]);
    expect(seen.required?.nonNullableMembers).toEqual(expect.arrayContaining(["Alpha", "Beta"]));
    expect(seen.required?.nonNullableProperties).toEqual(["shared"]);
    expect(seen.optional?.originalProperties).toEqual([]);
    expect(seen.optional?.nonNullableMembers).toEqual(expect.arrayContaining(["Alpha", "Beta"]));
    expect(seen.optional?.nonNullableMembers).not.toContain("undefined");
    expect(seen.optional?.nonNullableProperties).toEqual(["shared"]);
    expect(seen.nullable?.originalProperties).toEqual([]);
    expect(seen.nullable?.nonNullableMembers).toEqual(expect.arrayContaining(["Alpha", "Beta"]));
    expect(seen.nullable?.nonNullableMembers).not.toContain("null");
    expect(seen.nullable?.nonNullableProperties).toEqual(["shared"]);
    expect(seen.voidish?.originalProperties).toEqual([]);
    expect(seen.voidish?.nonNullableMembers).toEqual(expect.arrayContaining(["Alpha", "Beta"]));
    expect(seen.voidish?.nonNullableMembers).not.toContain("void");
    expect(seen.voidish?.nonNullableProperties).toEqual(["shared"]);
  });

  /**
   * Issue #560: a position query for an optional chain resolves the chain's
   * leftmost token, so `ChainExpression` nodes and optional calls came back as
   * the type of the chain's root object instead of the expression's own type.
   */
  integrationCase("resolves optional chain expressions to their own type", () => {
    const seen: Record<string, { readonly type: string; readonly services: string }> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "optional-chain-types",
      meta: {
        type: "problem",
        docs: {
          description: "exercise optional chain type lookup",
          requiresTypeChecking: true,
        },
        messages: { unexpected: "unexpected" },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        const text = (type: any): string => (type ? checker.typeToString(type) : "<undefined>");
        const record = (node: any): void => {
          seen[`${node.type} ${context.sourceCode.getText(node)}`] = {
            type: text(checker.getTypeAtLocation(node)),
            services: text(services.getTypeAtLocation(node)),
          };
        };
        return {
          CallExpression(node: any) {
            if (node.callee.type !== "Identifier" || node.callee.name !== "probe") {
              return;
            }
            const arg = node.arguments[0];
            record(arg);
            if (arg.type === "ChainExpression") {
              record(arg.expression);
            }
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("optional-chain-types", rule as any, {
      valid: [
        {
          code: [
            "class Target {",
            "  marker = 1;",
            "}",
            "class Inner {",
            "  plain: Target = new Target();",
            "  method(): Target {",
            "    return new Target();",
            "  }",
            "}",
            "class Holder {",
            "  plain: Target = new Target();",
            "  inner?: Inner;",
            "  get?: () => Target;",
            "  method(): Target {",
            "    return new Target();",
            "  }",
            "}",
            "function probe(_value: unknown): void {}",
            "const holder = new Holder();",
            "probe(holder.plain);",
            "probe(holder.method());",
            "probe(holder.inner?.plain);",
            "probe(holder.get?.());",
            "probe(holder.inner?.method());",
            "probe(holder.inner?.method().marker);",
            'probe(holder.inner?.["plain"]);',
            "probe(holder.method?.());",
            "declare const nullOnly: (() => Target) | null;",
            "probe(nullOnly?.());",
            "declare const anyResult: (() => any) | undefined;",
            "probe(anyResult?.());",
            "declare const asyncResult: (() => Promise<Target>) | undefined;",
            "async function awaitOptional() {",
            "  probe(await asyncResult?.());",
            "}",
            "declare const deep: any;",
            "probe(deep?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]?.[0]);",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    const expected: Record<string, string> = {
      "MemberExpression holder.plain": "Target",
      "CallExpression holder.method()": "Target",
      "ChainExpression holder.inner?.plain": "Target | undefined",
      "MemberExpression holder.inner?.plain": "Target | undefined",
      "ChainExpression holder.get?.()": "Target | undefined",
      "CallExpression holder.get?.()": "Target | undefined",
      "ChainExpression holder.inner?.method()": "Target | undefined",
      "CallExpression holder.inner?.method()": "Target | undefined",
      "ChainExpression holder.inner?.method().marker": "number | undefined",
      "MemberExpression holder.inner?.method().marker": "number | undefined",
      'ChainExpression holder.inner?.["plain"]': "Target | undefined",
      'MemberExpression holder.inner?.["plain"]': "Target | undefined",
      // `?.` on a value that cannot be nullish adds nothing, as in the checker.
      "ChainExpression holder.method?.()": "Target",
      "CallExpression holder.method?.()": "Target",
      // A left side that is nullable through `null` alone still short-circuits
      // to `undefined`.
      "ChainExpression nullOnly?.()": "Target | undefined",
      "CallExpression nullOnly?.()": "Target | undefined",
      // `any` absorbs the chain's `undefined`.
      "ChainExpression anyResult?.()": "any",
      "CallExpression anyResult?.()": "any",
      "AwaitExpression await asyncResult?.()": "Target | undefined",
      // Twenty computed links over `any`: each prefix resolves once per lookup.
      [`ChainExpression deep${"?.[0]".repeat(20)}`]: "any",
      [`MemberExpression deep${"?.[0]".repeat(20)}`]: "any",
    };
    expect(seen).toEqual(
      Object.fromEntries(
        Object.entries(expected).map(([key, type]) => [key, { type, services: type }]),
      ),
    );
  });

  /**
   * Issue #441: on a stable TypeScript 7 runtime the construct signature of a
   * class with an explicit constructor came back with `parameterSymbols`
   * undefined, because that runtime's compact declaration handle carries no
   * source range and the parameter names were only ever recovered by slicing
   * the declaration out of the source.
   */
  integrationCase("exposes parameter symbols on explicit construct signatures", () => {
    const seen: Record<string, readonly string[] | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "construct-signature-parameters",
      meta: {
        type: "problem",
        docs: {
          description: "exercise construct signature parameter symbols",
          requiresTypeChecking: true,
        },
        messages: { unexpected: "unexpected" },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          NewExpression(node: any) {
            const calleeType = checker.getTypeAtLocation(node.callee);
            if (!calleeType) {
              return;
            }
            const signature = checker.getSignaturesOfType(calleeType, SignatureKind.Construct)[0];
            if (!signature) {
              return;
            }
            seen[node.callee.name] = signature.parameterSymbols?.map((symbol) => symbol.name);
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("construct-signature-parameters", rule as any, {
      valid: [
        {
          code: [
            "class Beta {",
            "  constructor(first: number, second: string) {}",
            "}",
            "",
            'export const b = new Beta(1, "x");',
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.Beta).toEqual(["first", "second"]);
  });

  integrationCase("exposes constituent and mapped type traversal helpers", () => {
    const seen: Record<
      string,
      {
        args: readonly string[];
        parts: readonly string[];
        baseTypes: readonly string[];
        target?: string;
        isUnion: boolean;
        isIntersection: boolean;
      }
    > = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "type-relation-accessors",
      meta: {
        type: "problem",
        docs: {
          description: "exercise type relation accessors",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          TSPropertySignature(node: any) {
            const keyName = node.key?.name;
            if (!keyName) {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            if (!type) {
              return;
            }
            const baseTypes = checker.getBaseTypes(type).map((part) => checker.typeToString(part));
            const target = checker.getTargetOfType(type);
            seen[keyName] = {
              args: checker
                .getTypeArguments(type)
                .map((argument) => checker.typeToString(argument)),
              baseTypes,
              parts: checker.getTypesOfType(type).map((part) => checker.typeToString(part)),
              target: target ? checker.typeToString(target) : undefined,
              isUnion: checker.isUnionType(type),
              isIntersection: checker.isIntersectionType(type),
            };
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("type-relation-accessors", rule as any, {
      valid: [
        {
          code: [
            "interface Wrapper<T> {",
            "  value: T;",
            "}",
            "class Foo { value = 1; }",
            "interface Bag {",
            "  arr: Foo[];",
            "  tup: [Foo, number];",
            "  wrapped: Wrapper<string>;",
            "  union: Foo | string;",
            "  intersection: Foo & { x: number };",
            "  mapped: Readonly<Foo>;",
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.arr.args).toEqual(["Foo"]);
    expect(seen.arr.baseTypes).toEqual([]);
    expect(seen.tup.baseTypes).toEqual([]);
    expect(seen.wrapped.baseTypes).toEqual([]);
    expect(seen.union.isUnion).toBe(true);
    expect(seen.union.parts).toEqual(expect.arrayContaining(["Foo", "string"]));
    expect(seen.intersection.isIntersection).toBe(true);
    expect(seen.intersection.parts).toEqual(expect.arrayContaining(["Foo", "{ x: number; }"]));
    expect(seen.mapped.args).toEqual(["Foo"]);
    expect(seen.mapped.target).toBe("Readonly<T>");
  });

  integrationCase("walks base types through intersections without protocol errors", () => {
    const visited: string[] = [];
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "intersection-base-type-walk",
      meta: {
        type: "problem",
        docs: {
          description: "exercise recursive base type traversal",
          requiresTypeChecking: true,
        },
        messages: { unexpected: "unexpected" },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        const walk = (type: any, depth = 0) => {
          if (!type || depth > 8) {
            return;
          }
          visited.push(checker.typeToString(type));
          for (const base of checker.getBaseTypes(type)) {
            walk(base, depth + 1);
          }
        };
        return {
          TSPropertySignature(node: any) {
            if (node.key?.name === "target") {
              walk(services.getTypeAtLocation(node));
            }
          },
        };
      },
    });

    new RuleTester().run("intersection-base-type-walk", rule as any, {
      valid: [
        {
          code: [
            "class Base {}",
            "class Derived extends Base {}",
            "interface Props {",
            "  target: Derived & { extra: string };",
            "}",
          ].join("\n"),
        },
      ],
      invalid: [],
    });

    expect(visited[0]).toContain("Derived");
  });

  integrationCase("exposes symbols from type handles", () => {
    const seen: Record<string, string | null | undefined> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "type-symbol-accessor",
      meta: {
        type: "problem",
        docs: {
          description: "exercise type to symbol lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          TSPropertySignature(node: any) {
            if (node.key?.name !== "animal") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen.animal = type ? (checker.getSymbolOfType(type)?.name ?? null) : undefined;
          },
          PropertyDefinition(node: any) {
            if (node.key?.name !== "resident") {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen.resident = type ? (checker.getSymbolOfType(type)?.name ?? null) : undefined;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("type-symbol-accessor", rule as any, {
      valid: [
        {
          code: [
            "class Animal {}",
            "interface Bag {",
            "  animal: Animal;",
            "}",
            "class Habitat {",
            "  resident: Animal;",
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                  mode: "jsonrpc",
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    expect(seen.animal).toBe("Animal");
    expect(seen.resident).toBe("Animal");
  });

  integrationCase("exposes symbols for type references with the default corsa executable", () => {
    const seen: Record<string, string | null> = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "type-reference-symbol-accessor",
      meta: {
        type: "problem",
        docs: {
          description: "exercise type reference symbol lookup",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          TSTypeReference(node: any) {
            const name = node.typeName?.name;
            if (!name) {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            seen[name] = type ? (checker.getSymbolOfType(type)?.name ?? null) : null;
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("type-reference-symbol-accessor", rule as any, {
      valid: [
        {
          code: [
            "interface IThing {",
            "  readonly id: string;",
            "}",
            "class Animal {}",
            "class Dog extends Animal implements IThing {",
            '  readonly id: string = "rex";',
            "}",
            "const animal: Animal = new Dog();",
            "const thing: IThing = new Dog();",
          ].join("\n"),
        },
      ],
      invalid: [],
    });

    expect(seen).toEqual({
      Animal: "Animal",
      IThing: "IThing",
    });
  });

  integrationCase("does not expose corrupted mapped utility type symbols", () => {
    const seen: Record<
      string,
      | {
          readonly name: string | undefined;
          readonly codepoints: readonly number[] | null;
        }
      | undefined
    > = {};
    const createRule = OxlintUtils.RuleCreator((name) => `https://example.com/rules/${name}`);
    const rule = createRule({
      name: "mapped-utility-type-symbols",
      meta: {
        type: "problem",
        docs: {
          description: "exercise mapped utility type symbols",
          requiresTypeChecking: true,
        },
        messages: {
          unexpected: "unexpected",
        },
        schema: [],
      },
      defaultOptions: [],
      create(context: any) {
        const services = OxlintUtils.getParserServices(context);
        const checker = services.program.getTypeChecker();
        return {
          PropertyDefinition(node: any) {
            const keyName = node.key?.name;
            if (!keyName) {
              return;
            }
            const type = checker.getTypeAtLocation(node);
            const symbol = type ? checker.getSymbolOfType(type) : undefined;
            seen[keyName] = {
              name: symbol?.name,
              codepoints: symbol
                ? Array.from(symbol.name, (char) => char.codePointAt(0) ?? 0)
                : null,
            };
          },
        };
      },
    });

    const tester = new RuleTester();
    tester.run("mapped-utility-type-symbols", rule as any, {
      valid: [
        {
          code: [
            "class Animal {}",
            "interface IDog {",
            "  name: string;",
            "}",
            "class Dog extends Animal implements IDog {",
            '  readonly name: string = "Rex";',
            "}",
            "interface Box<T> {",
            "  value: T;",
            "}",
            "class Holder {",
            "  readonly readonlyDog: Readonly<Dog> = {} as Readonly<Dog>;",
            "  readonly partialDog: Partial<Dog> = {} as Partial<Dog>;",
            "  readonly requiredDog: Required<Dog> = {} as Required<Dog>;",
            "  readonly boxedDog: Box<Dog> = { value: {} as Dog };",
            "  readonly dogList: Dog[] = [];",
            "  readonly bareDog: Dog = {} as Dog;",
            '  readonly text: string = "";',
            "}",
          ].join("\n"),
          settings: {
            corsaOxlint: {
              parserOptions: {
                corsa: {
                  executable: realCorsaBinary,
                },
              },
            },
          },
        },
      ],
      invalid: [],
    });

    for (const key of ["readonlyDog", "partialDog", "requiredDog"] as const) {
      expect(seen[key]?.codepoints ?? []).not.toContain(0xfffd);
    }
    expect([undefined, "Readonly"]).toContain(seen.readonlyDog?.name);
    expect([undefined, "Partial"]).toContain(seen.partialDog?.name);
    expect([undefined, "Required"]).toContain(seen.requiredDog?.name);
    expect(seen.boxedDog?.name).toBe("Box");
    expect(seen.dogList?.name).toBe("Array");
    expect(seen.bareDog?.name).toBe("Dog");
    expect(seen.text?.name).toBeUndefined();
  });

  it("sends linted source text overlay changes when it differs from disk", () => {
    const workspace = mkdtempSync(resolve(tmpdir(), "corsa-oxlint-overlay-"));
    const srcDir = resolve(workspace, "src");
    mkdirSync(srcDir, { recursive: true });
    const filename = resolve(srcDir, "fixture.ts");
    const diskText = "const value: number = 1;\n";
    writeFileSync(filename, diskText);
    writeFileSync(
      resolve(workspace, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true }, include: ["src/**/*.ts"] }),
    );
    const paramsDir = resolve(workspace, "params");
    const previousParamsDir = process.env.CORSA_MOCK_PARAMS_DIR;
    process.env.CORSA_MOCK_PARAMS_DIR = paramsDir;
    try {
      const text = "const value: string = 'memory';\n";
      const checker = createTypeChecker({
        cwd: workspace,
        filename,
        settings: {
          corsaOxlint: {
            parserOptions: {
              project: ["tsconfig.json"],
              corsa: {
                executable: mockBinary,
                cwd: workspace,
                mode: "jsonrpc",
              },
            },
          },
        },
        sourceCode: {
          text,
        },
      } as any);

      checker.getTypeAtLocation({ type: "Identifier", range: [6, 11] } as any);

      const diskChecker = createTypeChecker({
        cwd: workspace,
        filename,
        settings: {
          corsaOxlint: {
            parserOptions: {
              project: ["tsconfig.json"],
              corsa: {
                executable: mockBinary,
                cwd: workspace,
                mode: "jsonrpc",
              },
            },
          },
        },
        sourceCode: {
          text: diskText,
        },
      } as any);

      diskChecker.getTypeAtLocation({ type: "Identifier", range: [6, 11] } as any);

      const updates = readFileSync(resolve(paramsDir, "updateSnapshot.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(updates.at(-2)?.overlayChanges?.upsert?.[0]).toMatchObject({
        document: filename,
        text,
        languageId: "typescript",
      });
      expect(updates.at(-1)?.overlayChanges?.delete).toEqual([filename]);
    } finally {
      if (previousParamsDir === undefined) {
        delete process.env.CORSA_MOCK_PARAMS_DIR;
      } else {
        process.env.CORSA_MOCK_PARAMS_DIR = previousParamsDir;
      }
    }
  });
});
