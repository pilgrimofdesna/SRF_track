// Runs inside the SRF page (main world). It only reads: when srf.js asks, it walks the page's Vue
// component tree and returns every component prop that holds ABC music text (SRF draws its score
// with abcjs, and the ABC text is the prop it passes to abcjs). Nothing on the page is changed.
(() => {
  'use strict';
  if (window.__sr4Main) return;
  window.__sr4Main = 1;

  const ABC_RE = /(^|\n)[ \t]*K:/;
  const MAX_NODES = 300000;

  function hostOf(c) {
    const el = c.subTree && c.subTree.el;
    if (!el) return null;
    return el.nodeType === 1 ? el : el.parentElement || null;
  }

  function smallProps(props, keys, skip) {
    const o = {};
    for (const k of keys) {
      if (k === skip) continue;
      let v;
      try { v = props[k]; } catch (e) { continue; }
      if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 120)) o[k] = v;
    }
    return o;
  }

  function scan() {
    const roots = document.querySelectorAll('[data-v-app]');
    const found = [];
    let visited = 0;
    for (const root of roots) {
      const stack = [root._vnode];
      const seen = new Set();
      while (stack.length && visited < MAX_NODES) {
        const v = stack.pop();
        if (!v || typeof v !== 'object' || seen.has(v)) continue;
        seen.add(v);
        visited++;
        const c = v.component;
        if (c) {
          let props = null, keys = [];
          try { props = c.props; keys = props ? Object.keys(props) : []; } catch (e) { keys = []; }
          for (const k of keys) {
            let val;
            try { val = props[k]; } catch (e) { continue; }
            if (typeof val !== 'string' || val.length > 200000 || !ABC_RE.test(val)) continue;
            const host = hostOf(c);
            found.push({
              prop: k,
              comp: (c.type && (c.type.__name || c.type.name)) || '',
              abc: val,
              notes: host ? host.querySelectorAll('.abcjs-note,.abcjs-rest').length : -1,
              hostClass: host ? String(host.getAttribute('class') || '').slice(0, 80) : '',
              inDialog: !!(host && host.closest('[role="dialog"],dialog,.assessment-score-dialog,.assignment-report-dialog')),
              extra: smallProps(props, keys, k)
            });
          }
          stack.push(c.subTree);
        }
        if (v.suspense) stack.push(v.suspense.activeBranch);
        const ch = v.children;
        if (Array.isArray(ch)) for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i]);
      }
    }
    return { roots: roots.length, visited, found };
  }

  document.addEventListener('sr4:req', e => {
    let req = {};
    try { req = JSON.parse(e.detail || '{}'); } catch (x) { /* ignore */ }
    let res;
    try { res = scan(); } catch (x) { res = { error: String((x && x.message) || x), found: [] }; }
    res.id = req.id;
    document.dispatchEvent(new CustomEvent('sr4:res', { detail: JSON.stringify(res) }));
  });
})();
