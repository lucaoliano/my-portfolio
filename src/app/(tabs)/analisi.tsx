import { useRouter } from 'expo-router';
import { HubGroup, HubRow, HubScreen } from '../../components/navigation/Hub';
import { Calculator, ShieldCheck } from '../../components/icons';
import { useScalableSavingsPlans } from '../../hooks/useScalableSavingsPlans';
import { auth } from '../../config/firebase';
import { formatNumber } from '../../utils/formatters';

export default function AnalysisHubScreen() {
  const router = useRouter();
  const { totalMonthlyAmount } = useScalableSavingsPlans(auth.currentUser?.uid);

  return (
    <HubScreen title="Analisi">
      <HubGroup>
        <HubRow
          label="Salute del portafoglio"
          detail="Concentrazione, costi e liquidità"
          Icon={ShieldCheck}
          onPress={() => router.push('/health-check')}
        />
        <HubRow
          label="Simulatore PAC"
          detail={totalMonthlyAmount > 0
            ? `Piani attivi su Scalable: €${formatNumber(totalMonthlyAmount)} al mese`
            : 'Quanto può crescere un piano di accumulo'}
          Icon={Calculator}
          onPress={() => router.push('/pac-calculator')}
        />
      </HubGroup>
    </HubScreen>
  );
}
