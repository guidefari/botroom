import { Badge } from '@/components/ui/badge';
import { Row, StatusDot, UsingHouseholdKey } from '@/forms';
import { KeyRowActions } from '../KeyRowActions';
import {
  isHostConfigured,
  onHouseholdKey,
  searchProviderStatus,
  type SearchProviderItem,
} from './search-provider-words';

export function SearchProviderRow({
  data,
  busy,
  editing,
  excluded,
  onEdit,
  onRemove,
}: {
  data: SearchProviderItem;
  busy: boolean;
  editing: boolean;
  excluded: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { tone, words, badge } = searchProviderStatus(data);
  const hostConfigured = isHostConfigured(data);
  const household = onHouseholdKey(data);
  return (
    <>
      <Row
        label={
          <span className="flex flex-wrap items-center gap-2">
            <StatusDot tone={tone} />
            <span>{data.label}</span>
            {badge && <Badge variant="outline">{badge}</Badge>}
            {hostConfigured && <Badge variant="outline">Host configured</Badge>}
            {excluded && <Badge variant="outline">Excluded by routing</Badge>}
          </span>
        }
        help={words}
      >
        {!editing && !household && (
          <KeyRowActions
            saved={data.connected}
            busy={busy}
            addLabel="Connect"
            canAdd={data.storage}
            targetLabel={data.label}
            onEdit={onEdit}
            onRemove={onRemove}
          />
        )}
      </Row>
      {household && !editing && (
        <UsingHouseholdKey
          what={`${data.label} key`}
          disabled={busy || !data.storage}
          onAddOwn={onEdit}
        />
      )}
    </>
  );
}
