import { useRouter } from 'expo-router';
import { HubGroup, HubRow, HubScreen } from '../../components/navigation/Hub';
import { Landmark, Receipt } from '../../components/icons';

export default function TaxHubScreen() {
  const router = useRouter();

  return (
    <HubScreen title="Fisco">
      <HubGroup>
        <HubRow
          label="Zainetto fiscale"
          detail="Plusvalenze, minusvalenze e scadenze"
          Icon={Receipt}
          onPress={() => router.push('/tax-report')}
        />
        <HubRow
          label="Bollo e IVAFE"
          detail="Stima delle imposte sul patrimonio"
          Icon={Landmark}
          onPress={() => router.push('/wealth-tax')}
        />
      </HubGroup>
    </HubScreen>
  );
}
