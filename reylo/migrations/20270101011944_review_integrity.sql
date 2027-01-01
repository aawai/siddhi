alter table item_comments add column question_id uuid;
-- Older review comments stored a question label, not a JSON selection.
update item_comments c set question_id=q.id, anchor_id=null, location=''
from questions q where c.item_id=q.item_id and c.location=('问题 ' || q.id::text);
alter table review_rounds add column dependency_snapshot jsonb default '[]' not null;
