import base from '@storeplix/config/eslint';

export default [
  ...base,
  { ignores: ['next-env.d.ts', 'public/**'] },
  {
    // PHASE-3-CONTRACT P3-11: no raw HTML anywhere in the storefront (equivalent of react/no-danger).
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: 'Merchant content is rendered with React elements only; dangerouslySetInnerHTML is forbidden.',
        },
        {
          selector: "Property[key.name='dangerouslySetInnerHTML']",
          message: 'Merchant content is rendered with React elements only; dangerouslySetInnerHTML is forbidden.',
        },
      ],
    },
  },
  {
    // PHASE-9D P9DA-QA-1: import `z` from '@/lib/zod' (sets jitless before any schema is built; no CSP eval probe).
    ignores: ['lib/zod.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: [{ name: 'zod', message: "Import { z } from '@/lib/zod' (jitless, CSP-safe), not from 'zod'." }] },
      ],
    },
  },
];
