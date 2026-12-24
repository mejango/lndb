# Lessons

## Site copy
- No middots (`·`, `&middot;`) anywhere on the website. Jango asked for this on 2026-12-24 after seeing
  "Gratis · PDF de una página · …". Use sentences with full stops for hint lines, parentheses for a
  price or count on a button ("Agregar al carrito ($80.000)", "Carrito (1)"), and `|` between links.
  Before finishing copy work: `grep -rn "·\|&middot;" --include="*.html" --include="*.js" .`

## Verifying layout
- After changing the text of a button, re-check the row it sits in at 375px and 320px. The book's
  "Agregar al carrito" label was longer than "Comprar libro" and pushed the WhatsApp button off the
  screen on phones; it shipped because only the cart flow was re-tested, not the layout.
