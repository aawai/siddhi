-- Before publication endpoints, signing a candidate also delivered it.
-- Derive the handoff from its own frozen pointer, never today's item.
update handoffs h set delivered_id=h.accepted_id
from candidates c join agreements g on g.id=c.agreement_id
where h.accepted_id=c.id and h.item_id=c.item_id and h.delivered_id is null
  and c.status='accepted' and g.snapshot->>'endpoint'='candidate';
