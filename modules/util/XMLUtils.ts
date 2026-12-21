import { getLogger } from '@jitsi/logger';

const logger = getLogger('util:XMLUtils');

/**
 * Parses an XML string into a Document.
 * @param xmlString - The XML string to parse.
 * @returns Parsed XML Document or null if parsing fails.
 */
export function parseXML(xmlString: string): Nullable<Document> {
    if (!xmlString || typeof xmlString !== 'string') {
        return null;
    }

    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlString, 'text/xml');

    // Check for parser errors.
    const parserError = findFirst(doc, 'parsererror');

    if (parserError) {
        logger.error('XML parsing error:', parserError.textContent || '');
        // Return the document anyway for compatibility
        // jQuery also returns a document with parser errors
    }

    return doc;
}

/**
 * Finds all elements matching the CSS selector within the given element.
 * @param element - The element or document to search within.
 * @param selector - CSS selector string.
 * @returns Array of matching elements.
 */
export function findAll(element: Element | Document, selector: string): Element[] {
    if (!element) {
        return [];
    }

    try {
        return Array.from(element.querySelectorAll(selector));
    } catch (error) {
        logger.error('findAll error:', selector, error);

        return [];
    }
}

/**
 * Gets the value of an attribute from an element.
 * @param element - The element to get the attribute from.
 * @param name - The attribute name.
 * @returns The attribute value or null if not found.
 */
export function getAttribute(element: Element | null, name: string): string | null {
    if (!element || !name) {
        return null;
    }

    return element.getAttribute(name);
}

/**
 * Sets an attribute on an element.
 * @param element - The element to set the attribute on.
 * @param name - The attribute name.
 * @param value - The attribute value.
 */
export function setAttribute(element: Element | null, name: string, value: string): void {
    if (!element || !name) {
        return;
    }

    element.setAttribute(name, value);
}

/**
 * Gets the text content of an element.
 * @param element - The element to get text from.
 * @returns The text content or empty string if element is null.
 */
export function getText(element: Element | null): string {
    if (!element) {
        return '';
    }

    return element.textContent || '';
}

/**
 * Sets the text content of an element.
 * @param element - The element to set text on.
 * @param text - The text content to set.
 */
export function setText(element: Element | null, text: string): void {
    if (!element) {
        return;
    }

    element.textContent = text;
}

/**
 * Gets the child elements of an element (excluding text nodes).
 * @param element - The parent element.
 * @returns Array of child elements.
 */
export function getChildren(element: Element): Element[] {
    if (!element) {
        return [];
    }

    return Array.from(element.children);
}

/**
 * Gets the first child of a node which is an element (optionally, which has a given tag name), skipping text and
 * other non-element nodes.
 *
 * Use this instead of `firstElementChild`: on React Native the DOM is provided by xmldom, which implements
 * `firstChild`/`childNodes` but not the element-traversal accessors (`firstElementChild`, `lastElementChild`, etc.).
 *
 * @param node - The parent node.
 * @param tagName - If given, only an element with this tag name qualifies.
 * @returns The first matching child element, or null.
 */
export function getFirstChildElement(node: Node | null | undefined, tagName?: string): Element | null {
    if (!node) {
        return null;
    }
    const childNodes = node.childNodes;

    for (let i = 0; i < childNodes.length; i++) {
        const child = childNodes[i];

        if (child.nodeType === 1 && (tagName === undefined || (child as Element).tagName === tagName)) {
            return child as Element;
        }
    }

    return null;
}

/**
 * Gets the last child of a node which is an element (optionally, which has a given tag name), skipping text and
 * other non-element nodes. See {@link getFirstChildElement} for why this exists.
 *
 * @param node - The parent node.
 * @param tagName - If given, only an element with this tag name qualifies.
 * @returns The last matching child element, or null.
 */
export function getLastChildElement(node: Node | null | undefined, tagName?: string): Element | null {
    if (!node) {
        return null;
    }
    const childNodes = node.childNodes;

    for (let i = childNodes.length - 1; i >= 0; i--) {
        const child = childNodes[i];

        if (child.nodeType === 1 && (tagName === undefined || (child as Element).tagName === tagName)) {
            return child as Element;
        }
    }

    return null;
}

/**
 * Gets the child elements of a node which have a given tag name and declare a given namespace with their own xmlns
 * attribute, skipping text and other non-element nodes.
 *
 * Use this instead of a `[*|xmlns="..."]` selector when the namespace of the element must be checked. That selector
 * matches an attribute with the local name xmlns in any namespace, so it also matches an element of another namespace
 * which has a prefixed attribute such as `q:xmlns="..."`.
 *
 * @param node - The parent node.
 * @param tagName - The tag name of the child elements.
 * @param namespace - The namespace of the child elements.
 * @returns The matching child elements, in document order.
 */
export function getChildElementsByNamespace(
        node: Node | null | undefined,
        tagName: string,
        namespace: string): Element[] {
    if (!node) {
        return [];
    }
    const childNodes = node.childNodes;
    const result: Element[] = [];

    for (let i = 0; i < childNodes.length; i++) {
        const child = childNodes[i] as Element;

        if (child.nodeType === 1 && child.tagName === tagName && child.getAttribute('xmlns') === namespace) {
            result.push(child);
        }
    }

    return result;
}

/**
 * Finds the first element which matches a selector in the child elements of a node which have a given tag name and
 * namespace. The child elements are checked in document order. See {@link getChildElementsByNamespace}.
 *
 * @param node - The parent node.
 * @param tagName - The tag name of the child elements.
 * @param namespace - The namespace of the child elements.
 * @param selector - CSS selector string, relative to each child element (for example `:scope>status[code="110"]`).
 * @returns The first matching element or null.
 */
export function findFirstInChildElements(
        node: Node | null | undefined,
        tagName: string,
        namespace: string,
        selector: string): Element | null {
    for (const child of getChildElementsByNamespace(node, tagName, namespace)) {
        const element = findFirst(child, selector);

        if (element) {
            return element;
        }
    }

    return null;
}

/**
 * Gets the first direct child element with a given local name in a given namespace, which defaults to the namespace
 * of the parent element.
 *
 * A CSS type selector such as `:scope>subject` matches an element by its local name in any namespace. Use this when
 * the namespace matters, for example to find the `<subject>` of a `jabber:client` message the way an XMPP server
 * does, where a `<subject>` in another namespace is a different element. Unlike
 * {@link getChildElementsByNamespace}, this also matches a child that inherits the namespace of its parent instead
 * of declaring it with its own xmlns attribute.
 *
 * @param element - The parent element.
 * @param localName - The local name of the child element.
 * @param namespaceURI - The namespace of the child element. Defaults to the namespace of the parent element.
 * @returns The first matching child element, or null.
 */
export function getChildElementNS(
        element: Element | null | undefined,
        localName: string,
        namespaceURI: string | null = element?.namespaceURI ?? null): Element | null {
    if (!element) {
        return null;
    }
    const childNodes = element.childNodes;

    for (let i = 0; i < childNodes.length; i++) {
        const child = childNodes[i] as Element;

        if (child.nodeType === 1
                && child.localName === localName
                && (child.namespaceURI ?? null) === namespaceURI) {
            return child;
        }
    }

    return null;
}

/**
 * Checks if any elements match the selector within the given element.
 * @param element - The element or document to search within.
 * @param selector - CSS selector string.
 * @returns True if at least one element matches the selector.
 */
export function exists(element: Element | Document, selector: string): boolean {
    if (!element) {
        return false;
    }

    try {
        return element.querySelector(selector) !== null;
    } catch (error) {
        logger.error('exists error:', selector, error);

        return false;
    }
}

/**
 * Gets the first element matching the selector, or null if none found.
 * This is a convenience function equivalent to findAll(...)[0] || null.
 * @param element - The element or document to search within.
 * @param selector - CSS selector string.
 * @returns The first matching element or null.
 */
export function findFirst(element: Element | Document, selector: string): Element | null {
    if (!element) {
        return null;
    }

    try {
        return element.querySelector(selector);
    } catch (error) {
        logger.error('findFirst error:', selector, error);

        return null;
    }
}

/**
 * Matches the characters that are not allowed in an XML 1.0 document. Sending
 * such characters (e.g. the START OF TEXT control character U+0002) in a
 * message produces a malformed stanza which makes the server terminate the
 * stream, dropping everyone from the meeting.
 *
 * The pattern is the inverse of the characters allowed by the XML 1.0
 * specification:
 *
 *     #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]
 *
 * Encoding the allowed ranges (rather than denying a list of forbidden ones)
 * keeps every permitted code point intact - including astral characters such
 * as emoji, which are represented as surrogate pairs - while stripping lone
 * surrogates (U+D800-U+DFFF), which are invalid in XML 1.0. The unicode flag
 * makes the pattern operate on whole code points instead of surrogate halves.
 */
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS_REGEXP = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

/**
 * Removes the characters that are not allowed in an XML 1.0 document from the
 * given string.
 * @param text - The text to sanitize.
 * @returns The text without the XML-invalid characters.
 */
export function stripXMLInvalidChars(text: string): string {
    return text.replace(INVALID_XML_CHARS_REGEXP, '');
}
