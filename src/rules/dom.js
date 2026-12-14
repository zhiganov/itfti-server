export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'className') node.className = value;
    else if (['value', 'checked', 'disabled', 'hidden'].includes(key)) node[key] = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
  }
  return node;
}

export const link = (href, text, props = {}) => el('a', {
  href, ...(href.startsWith('https:') ? { target: '_blank', rel: 'noopener noreferrer' } : {}), ...props,
}, text);

export function notice(text, error = false) {
  return el('p', { className: 'notice', role: error ? 'alert' : 'status', tabindex: '-1' }, text);
}

// daisyUI pieces (#158). One look per kind, so pages don't pick classes:
// primary is the ink slab, secondary the outlined slab, quiet a text-weight
// button for small actions in a row.
const BUTTON_KINDS = { primary: 'btn-primary', secondary: 'btn-primary btn-outline', quiet: 'btn-ghost', danger: 'btn-error btn-outline' };
const buttonClass = (kind = 'primary', size, extra) => ['btn', BUTTON_KINDS[kind] || BUTTON_KINDS.primary, size && `btn-${size}`, extra].filter(Boolean).join(' ');

export function button(label, { kind, size, className, type = 'button', ...props } = {}) {
  return el('button', { type, className: buttonClass(kind, size, className), ...props }, label);
}

export function buttonLink(href, label, { kind, size, className, ...props } = {}) {
  return link(href, label, { className: buttonClass(kind, size, className), ...props });
}

// A row of buttons that sit together.
export const buttonGroup = (...buttons) => el('div', { className: 'button-group' }, ...buttons);

// A short fact about a record, such as "Stated by the project".
export function badge(text, { className, ...props } = {}) {
  return el('span', { className: ['badge badge-outline', className].filter(Boolean).join(' '), ...props }, text);
}

// A section closed by default. <details> keeps it working without script and
// for keyboard and screen-reader users.
export function collapse(title, ...children) {
  const props = children[0] && !(children[0] instanceof Node) && !Array.isArray(children[0]) && typeof children[0] === 'object' ? children.shift() : {};
  const { className, open, ...rest } = props;
  return el('details', { className: ['collapse collapse-arrow', className].filter(Boolean).join(' '), open, ...rest },
    el('summary', { className: 'collapse-title' }, title),
    el('div', { className: 'collapse-content' }, ...children));
}

export function field(label, name, value = '', { help, multiline, options, optionLabel = (option) => option.replaceAll('-', ' '), ...props } = {}) {
  const id = name.replaceAll('.', '-');
  const control = options
    ? el('select', { id, name, ...props }, options.map((option) => el('option', {
      value: option, selected: option === value,
    }, optionLabel(option))))
    : el(multiline ? 'textarea' : 'input', { id, name, value, ...props });
  if (help) control.setAttribute('aria-describedby', [...new Set([...(props['aria-describedby'] || '').split(' ').filter(Boolean), `${id}-help`])].join(' '));
  return el('div', { className: 'field' },
    el('label', { for: id }, label), control,
    help && el('p', { id: `${id}-help`, className: 'hint' }, help),
  );
}

export function supportLinkField(label, value) {
  return field(label, 'supportProfile', value, {
    type: 'url', maxlength: '2048',
    help: 'Where you ask for funding, people or advice.',
  });
}

// A problem with one field, said directly under it and tied to it with
// aria-describedby and aria-invalid. Focus moves to the field.
export function showFieldError(control, message) {
  const id = `${control.id}-error`;
  let line = control.closest('.field')?.querySelector(`#${id}`);
  if (!line) {
    line = el('p', { id, className: 'field-error' });
    (control.closest('.field') || control.parentElement).append(line);
  }
  line.textContent = message;
  line.hidden = false;
  control.setAttribute('aria-invalid', 'true');
  control.setAttribute('aria-describedby', [...new Set([...(control.getAttribute('aria-describedby') || '').split(' ').filter(Boolean), id])].join(' '));
  control.focus();
}

export function clearFieldError(control) {
  const id = `${control.id}-error`;
  const line = control.closest('.field')?.querySelector(`#${id}`);
  if (!line || line.hidden) return;
  line.hidden = true;
  control.removeAttribute('aria-invalid');
  const rest = (control.getAttribute('aria-describedby') || '').split(' ').filter((part) => part && part !== id);
  if (rest.length) control.setAttribute('aria-describedby', rest.join(' '));
  else control.removeAttribute('aria-describedby');
}
