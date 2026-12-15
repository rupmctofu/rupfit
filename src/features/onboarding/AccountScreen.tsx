import { Card, PrimaryAction } from '../../design-system';
import type { AuthPort } from '../../cloud/auth';
import { AccountForm, AccountIntro } from '../profile/AccountForm';
import './onboarding.css';

export interface AccountScreenProps {
  /** El servicio de cuentas, ya cargado por la puerta: esta pantalla no lo importa. */
  readonly auth: AuthPort;
  /** Lo que el servicio exige de una contraseña, para no repetir el número en la copia. */
  readonly passwordMinLength: number;
  /** Continue to the local routines; sign-in is still available in Ajustes. */
  readonly onSkip: () => void;
}

export function AccountScreen({
  auth,
  passwordMinLength,
  onSkip,
}: AccountScreenProps): React.ReactElement {
  return (
    <div className="entry">
      <h1 className="ds-screen-title">Rupfit</h1>
      <PrimaryAction onClick={onSkip}>Seguir sin cuenta</PrimaryAction>
      <details className="setup__options">
        <summary>Entrar en mi cuenta</summary>
        <Card>
          <AccountIntro />
          <AccountForm auth={auth} passwordMinLength={passwordMinLength} />
        </Card>
      </details>
    </div>
  );
}
