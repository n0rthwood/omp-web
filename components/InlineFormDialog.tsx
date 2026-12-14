"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { ExtensionUiRequest, ExtensionUiResponse } from "@/lib/types";

type FormRequest = Extract<ExtensionUiRequest, { method: "form" }>;
type FormResponse = Omit<Extract<ExtensionUiResponse, { data: Record<string, string | number | boolean | string[]> }>, "type" | "id">;
export type InlineFormValue = string | number | boolean | string[];
export type InlineFormData = Record<string, InlineFormValue>;

type SafeOption = {
  value: string;
  label: string;
  selected: boolean;
  disabled: boolean;
};

export type SafeFormControl = {
  id: string;
  tag: "input" | "textarea" | "select";
  type: string;
  name: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  required: boolean;
  multiple: boolean;
  placeholder?: string;
  rows?: number;
  options: SafeOption[];
};

type SafeFormNode =
  | { kind: "text"; text: string }
  | { kind: "element"; tag: string; controlId?: string; children: SafeFormNode[] };

export type SafeFormModel = {
  nodes: SafeFormNode[];
  controls: SafeFormControl[];
  initialValues: Record<string, string | boolean | string[]>;
};

const ALLOWED_TAGS = new Set([
  "form", "fieldset", "legend", "label", "div", "p", "span", "strong", "b", "em", "i",
  "br", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "input", "textarea", "select", "option",
]);
const ALLOWED_INPUT_TYPES = new Set(["radio", "checkbox", "text", "number", "range", "email", "url", "search", "tel", "password", "date", "hidden"]);
const BLOCK_TAGS = new Set(["form", "fieldset", "div", "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li"]);

type HtmlNode = {
  tag: string;
  text?: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    switch (entity.toLowerCase()) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
      case "nbsp": return " ";
      default: return match;
    }
  });
}

const VOID_TAGS = new Set(["input", "br", "hr", "img", "meta", "link", "area", "base", "col", "embed", "source", "track", "wbr"]);
const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

/** Minimal tolerant HTML tokenizer used when DOMParser is unavailable (Bun tests / SSR). */
function tokenizeHtml(html: string): HtmlNode {
  const root: HtmlNode = { tag: "#root", attrs: {}, children: [] };
  const stack = [root];
  let index = 0;
  const pushText = (text: string) => {
    if (text) stack.at(-1)!.children.push({ tag: "#text", text: decodeEntities(text), attrs: {}, children: [] });
  };
  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open < 0) {
      pushText(html.slice(index));
      break;
    }
    pushText(html.slice(index, open));
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      index = end < 0 ? html.length : end + 3;
      continue;
    }
    const closeMatch = /^<\/\s*([a-zA-Z][\w-]*)\s*>/.exec(html.slice(open));
    if (closeMatch) {
      const tag = closeMatch[1].toLowerCase();
      for (let depth = stack.length - 1; depth > 0; depth--) {
        if (stack[depth].tag === tag) {
          stack.length = depth;
          break;
        }
      }
      index = open + closeMatch[0].length;
      continue;
    }
    const openMatch = /^<\s*([a-zA-Z][\w-]*)/.exec(html.slice(open));
    if (!openMatch) {
      if (html.startsWith("<!", open) || html.startsWith("<?", open)) {
        const end = html.indexOf(">", open);
        index = end < 0 ? html.length : end + 1;
      } else {
        pushText("<");
        index = open + 1;
      }
      continue;
    }
    const tag = openMatch[1].toLowerCase();
    let cursor = open + openMatch[0].length;
    const attrs: Record<string, string> = {};
    let selfClosing = false;
    while (cursor < html.length) {
      const rest = html.slice(cursor);
      const space = /^\s+/.exec(rest);
      if (space) {
        cursor += space[0].length;
        continue;
      }
      if (rest.startsWith("/>")) {
        selfClosing = true;
        cursor += 2;
        break;
      }
      if (rest.startsWith(">")) {
        cursor += 1;
        break;
      }
      const attrMatch = /^[^\s=\/>]+/.exec(rest);
      if (!attrMatch) break;
      const attrName = attrMatch[0].toLowerCase();
      cursor += attrMatch[0].length;
      const equals = /^\s*=\s*/.exec(html.slice(cursor));
      if (!equals) {
        attrs[attrName] = "";
        continue;
      }
      cursor += equals[0].length;
      const quote = html[cursor];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, cursor + 1);
        attrs[attrName] = decodeEntities(html.slice(cursor + 1, end < 0 ? html.length : end));
        cursor = end < 0 ? html.length : end + 1;
      } else {
        const valueMatch = /^[^\s>]*/.exec(html.slice(cursor));
        attrs[attrName] = decodeEntities(valueMatch?.[0] ?? "");
        cursor += valueMatch?.[0].length ?? 0;
      }
    }
    const node: HtmlNode = { tag, attrs, children: [] };
    stack.at(-1)!.children.push(node);
    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closePattern = new RegExp(`</\\s*${tag}\\s*>`, "i");
      const rest = html.slice(cursor);
      const close = closePattern.exec(rest);
      const raw = close ? rest.slice(0, close.index) : rest;
      if (raw) node.children.push({ tag: "#text", text: decodeEntities(raw), attrs: {}, children: [] });
      index = close ? cursor + close.index + close[0].length : html.length;
      continue;
    }
    if (!selfClosing && !VOID_TAGS.has(tag)) stack.push(node);
    index = cursor;
  }
  return root;
}

function domToHtmlNode(node: Node): HtmlNode | null {
  if (node.nodeType === Node.TEXT_NODE) return { tag: "#text", text: node.textContent ?? "", attrs: {}, children: [] };
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const element = node as Element;
  const attrs: Record<string, string> = {};
  for (const attribute of Array.from(element.attributes)) attrs[attribute.name.toLowerCase()] = attribute.value;
  return {
    tag: element.tagName.toLowerCase(),
    attrs,
    children: Array.from(node.childNodes).flatMap((child) => {
      const converted = domToHtmlNode(child);
      return converted ? [converted] : [];
    }),
  };
}

function findFirst(node: HtmlNode, tag: string): HtmlNode | null {
  if (node.tag === tag) return node;
  for (const child of node.children) {
    const found = findFirst(child, tag);
    if (found) return found;
  }
  return null;
}

function nodeText(node: HtmlNode): string {
  if (node.tag === "#text") return node.text ?? "";
  return node.children.map((child) => nodeText(child)).join("");
}

function collapsedText(node: HtmlNode): string {
  return nodeText(node).replace(/\s+/g, " ").trim();
}

/** Parse host-provided form HTML safely, retaining only allowlisted tags and control attributes. */
export function parseSafeFormHtml(html: string): SafeFormModel {
  let root: HtmlNode;
  if (typeof DOMParser !== "undefined") {
    const document = new DOMParser().parseFromString(html, "text/html");
    const converted = domToHtmlNode(document.body);
    root = converted ?? { tag: "#root", attrs: {}, children: [] };
  } else {
    root = tokenizeHtml(html);
  }
  const formRoot = findFirst(root, "form") ?? root;
  const controls: SafeFormControl[] = [];
  let nextControlId = 0;

  const visit = (node: HtmlNode): SafeFormNode | null => {
    if (node.tag === "#text") return { kind: "text", text: node.text ?? "" };
    const tag = node.tag;
    if (!ALLOWED_TAGS.has(tag)) return null;

    if (tag === "input") {
      const type = (node.attrs.type ?? "text").toLowerCase();
      if (!ALLOWED_INPUT_TYPES.has(type)) return null;
      const control: SafeFormControl = {
        id: `form-control-${nextControlId++}`,
        tag: "input",
        type,
        name: node.attrs.name ?? "",
        value: node.attrs.value ?? (type === "checkbox" || type === "radio" ? "on" : ""),
        checked: "checked" in node.attrs,
        disabled: "disabled" in node.attrs,
        required: "required" in node.attrs,
        multiple: false,
        placeholder: node.attrs.placeholder,
        options: [],
      };
      controls.push(control);
      return { kind: "element", tag, controlId: control.id, children: [] };
    }

    if (tag === "textarea") {
      const rows = Number(node.attrs.rows);
      const control: SafeFormControl = {
        id: `form-control-${nextControlId++}`,
        tag: "textarea",
        type: "textarea",
        name: node.attrs.name ?? "",
        value: nodeText(node),
        checked: false,
        disabled: "disabled" in node.attrs,
        required: "required" in node.attrs,
        multiple: false,
        placeholder: node.attrs.placeholder,
        rows: Number.isFinite(rows) && rows > 0 ? rows : 4,
        options: [],
      };
      controls.push(control);
      return { kind: "element", tag, controlId: control.id, children: [] };
    }

    if (tag === "select") {
      const options = node.children
        .filter((child) => child.tag === "option")
        .map((option) => {
          const label = collapsedText(option);
          return {
            value: option.attrs.value ?? label,
            label,
            selected: "selected" in option.attrs,
            disabled: "disabled" in option.attrs,
          };
        });
      const multiple = "multiple" in node.attrs;
      if (!multiple && !options.some((option) => option.selected)) {
        const first = options.find((option) => !option.disabled);
        if (first) first.selected = true;
      }
      const control: SafeFormControl = {
        id: `form-control-${nextControlId++}`,
        tag: "select",
        type: "select",
        name: node.attrs.name ?? "",
        value: multiple ? options.filter((option) => option.selected).map((option) => option.value).join("\u0000") : (options.find((option) => option.selected)?.value ?? ""),
        checked: false,
        disabled: "disabled" in node.attrs,
        required: "required" in node.attrs,
        multiple,
        options,
      };
      controls.push(control);
      return {
        kind: "element",
        tag,
        controlId: control.id,
        children: options.map((option) => ({
          kind: "element",
          tag: "option",
          children: [{ kind: "text", text: option.label }],
        })),
      };
    }

    const children = node.children.flatMap((child) => {
      const safe = visit(child);
      return safe ? [safe] : [];
    });
    return { kind: "element", tag, children };
  };

  const nodes = formRoot.children.flatMap((child) => {
    const safe = visit(child);
    return safe ? [safe] : [];
  });
  const initialValues: SafeFormModel["initialValues"] = {};
  for (const control of controls) {
    if (control.tag === "select") {
      const selected = control.options.filter((option) => option.selected && !option.disabled).map((option) => option.value);
      initialValues[control.id] = control.multiple ? selected : (selected[0] ?? "");
    } else if (control.type === "radio" || control.type === "checkbox") {
      initialValues[control.id] = control.checked && !control.disabled;
    } else {
      initialValues[control.id] = control.value;
    }
  }
  // Radio state is exclusive: keep only the first preselected option per group,
  // mirroring choiceValue's scalar result (options.flatMap(...)[0]).
  const radioGroups = new Map<string, SafeFormControl[]>();
  for (const control of controls) {
    if (control.type !== "radio" || !control.name) continue;
    const group = radioGroups.get(control.name) ?? [];
    group.push(control);
    radioGroups.set(control.name, group);
  }
  for (const group of radioGroups.values()) {
    let kept = false;
    for (const control of group) {
      if (initialValues[control.id] === true) {
        if (kept) initialValues[control.id] = false;
        else kept = true;
      }
    }
  }
  return { nodes, controls, initialValues };
}

/**
 * Apply a radio/checkbox change event to form state. Native radio exclusivity
 * only updates the DOM; controlled React state must uncheck same-name siblings
 * explicitly or collection keeps returning the first checked option.
 */
export function applyInlineFormChoice(
  values: Record<string, string | boolean | string[]>,
  controls: SafeFormControl[],
  control: SafeFormControl,
  checked: boolean,
): Record<string, string | boolean | string[]> {
  const next = { ...values };
  if (control.type === "radio" && checked && control.name) {
    for (const sibling of controls) {
      if (sibling.type === "radio" && sibling.name === control.name) next[sibling.id] = false;
    }
  }
  next[control.id] = checked;
  return next;
}

function numericValue(control: SafeFormControl, value: string): string | number {
  if ((control.type === "number" || control.type === "range") && value.trim() !== "") {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return value;
}

/** Collect data in the same shape as SDK parseFormDialogResponse expects. */
export function collectInlineFormData(model: SafeFormModel, values: Record<string, string | boolean | string[]>): InlineFormData {
  const data: InlineFormData = Object.create(null) as InlineFormData;
  const choiceGroups = new Map<string, SafeFormControl[]>();
  for (const control of model.controls) {
    if (!control.name) continue;
    if (control.type === "radio" || control.type === "checkbox") {
      if (control.disabled) {
        const key = `${control.type}\u0000${control.name}`;
        const group = choiceGroups.get(key) ?? [];
        group.push(control);
        choiceGroups.set(key, group);
        continue;
      }
      const key = `${control.type}\u0000${control.name}`;
      const group = choiceGroups.get(key) ?? [];
      group.push(control);
      choiceGroups.set(key, group);
      continue;
    }
    const value = values[control.id];
    if (control.type === "hidden") data[control.name] = typeof value === "string" ? value : control.value;
    else if (control.tag === "select") {
      const selected = Array.isArray(value) ? value : [typeof value === "string" ? value : control.value];
      const enabled = selected.filter((entry) => control.options.some((option) => option.value === entry && !option.disabled));
      if (control.multiple) data[control.name] = enabled;
      else if (enabled[0] !== undefined) data[control.name] = enabled[0];
    } else data[control.name] = numericValue(control, typeof value === "string" ? value : control.value);
  }
  for (const [key, group] of choiceGroups) {
    const [type, name] = key.split("\u0000");
    const selected = group.filter((control) => values[control.id] === true).map((control) => control.value);
    if (type === "radio") {
      if (selected[0] !== undefined) data[name!] = selected[0];
    } else if (group.length > 1) {
      data[name!] = selected;
    } else if (selected[0] !== undefined) {
      data[name!] = selected[0];
    }
  }
  return data;
}

export function InlineFormDialog({ request, onRespond }: {
  request: FormRequest;
  onRespond: (request: FormRequest, response: FormResponse | { cancelled: true }) => void;
}) {
  const { t } = useI18n();
  // ChatWindow keys this dialog by request id; initial parse/state are mount-scoped.
  const [model] = useState(() => parseSafeFormHtml(request.html));
  const [values, setValues] = useState<Record<string, string | boolean | string[]>>(model.initialValues);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  useEffect(() => {
    if (!request.expiresAt) return;
    const delay = Math.max(0, request.expiresAt - Date.now());
    const timer = window.setTimeout(() => {
      onRespond(request, { data: collectInlineFormData(model, valuesRef.current), timedOut: true });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [request.id, request.expiresAt, model, onRespond]);

  const update = (control: SafeFormControl, value: string | boolean | string[]) => {
    setValues((current) => ({ ...current, [control.id]: value }));
  };
  const controlById = (id: string) => model.controls.find((control) => control.id === id);
  const renderNode = (node: SafeFormNode, index: number, insideLabel = false): ReactNode => {
    if (node.kind === "text") return node.text;
    const control = node.controlId ? controlById(node.controlId) : undefined;
    const children = node.children.map((child, childIndex) => (
      <span key={`${index}-${childIndex}`}>{renderNode(child, childIndex, insideLabel || node.tag === "label")}</span>
    ));
    if (node.tag === "br") return <br key={index} />;
    if (control?.tag === "input") {
      const value = values[control.id];
      if (control.type === "hidden") return null;
      if (control.type === "radio" || control.type === "checkbox") {
        const checked = value === true;
        // The visually hidden input covers the whole option row and stays the
        // real hit target; the custom dot is decorative only.
        const option = <span key={index} style={{ display: "flex", alignItems: "flex-start", gap: 5, position: "relative", cursor: control.disabled ? "default" : "pointer", color: "var(--text)" }}>
          <input type={control.type} name={control.name || undefined} value={control.value} checked={checked} disabled={control.disabled} required={control.required} onChange={(event) => setValues((current) => applyInlineFormChoice(current, model.controls, control, event.currentTarget.checked))} style={{ position: "absolute", inset: 0, opacity: 0, margin: 0, cursor: control.disabled ? "default" : "pointer" }} />
          <span aria-hidden="true" style={{ pointerEvents: "none", color: checked ? "var(--accent)" : "var(--text-muted)", fontFamily: "var(--font-mono)" }}>{control.type === "radio" ? (checked ? "● " : "○ ") : (checked ? "☑ " : "☐ ")}</span>
          <span style={{ pointerEvents: "none" }}>{children}</span>
        </span>;
        return insideLabel ? option : <label key={index}>{option}</label>;
      }
      return <input key={index} type={control.type} name={control.name || undefined} value={typeof value === "string" ? value : ""} placeholder={control.placeholder} disabled={control.disabled} required={control.required} onChange={(event) => update(control, event.currentTarget.value)} style={{ width: "100%", padding: "7px 8px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)", color: "var(--text)" }} />;
    }
    if (control?.tag === "textarea") {
      const value = values[control.id];
      return <textarea key={index} name={control.name || undefined} value={typeof value === "string" ? value : ""} placeholder={control.placeholder} rows={control.rows} disabled={control.disabled} required={control.required} onChange={(event) => update(control, event.currentTarget.value)} style={{ width: "100%", padding: "7px 8px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)", color: "var(--text)", resize: "vertical" }} />;
    }
    if (control?.tag === "select") {
      const value = values[control.id];
      const selected = control.multiple ? (Array.isArray(value) ? value : []) : (typeof value === "string" ? value : "");
      return <select key={index} name={control.name || undefined} value={selected} multiple={control.multiple} disabled={control.disabled} required={control.required} onChange={(event) => update(control, control.multiple ? Array.from(event.currentTarget.selectedOptions, (option) => option.value) : event.currentTarget.value)} style={{ width: "100%", padding: "7px 8px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)", color: "var(--text)" }}>
        {control.options.map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
      </select>;
    }
    const style = BLOCK_TAGS.has(node.tag) ? { display: "block", margin: node.tag === "p" ? "7px 0" : undefined, lineHeight: 1.5 } : undefined;
    if (node.tag === "fieldset") return <fieldset key={index} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: "8px 10px", margin: "8px 0" }}>{children}</fieldset>;
    if (node.tag === "legend") return <legend key={index} style={{ padding: "0 5px", color: "var(--text)", fontWeight: 650 }}>{children}</legend>;
    if (node.tag === "label") return <label key={index} style={{ display: "block", cursor: "pointer" }}>{children}</label>;
    return <span key={index} style={style}>{children}</span>;
  };

  return <div data-testid="extension-inline-dialog" role="group" aria-label="Form question" style={{ margin: "10px 0", border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg)", overflow: "hidden" }}>
    <div style={{ padding: "12px 14px", borderBottom: "1px solid var(--border)" }}>
      <div style={{ color: "var(--text)", fontSize: 14, fontWeight: 650 }}>{t("chat.agentQuestion")}</div>
      <div style={{ marginTop: 3, color: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}>{t("chat.extensionRequest")}</div>
    </div>
    <div style={{ padding: 14 }}>{model.nodes.map((node, index) => <span key={index}>{renderNode(node, index)}</span>)}</div>
    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--border)", background: "var(--bg-panel)" }}>
      <button type="button" onClick={() => onRespond(request, { cancelled: true })} style={{ padding: "6px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)", color: "var(--text-muted)", cursor: "pointer" }}>{t("chat.cancel")}</button>
      <button type="button" onClick={() => onRespond(request, { data: collectInlineFormData(model, values) })} style={{ padding: "6px 10px", border: "1px solid var(--accent)", borderRadius: 6, background: "var(--accent)", color: "#fff", cursor: "pointer" }}>{t("chat.submit")}</button>
    </div>
  </div>;
}
