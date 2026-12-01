import type { Locale } from '@/i18n';
import { getHome } from '@/i18n/home';
import { APP_URL, GOOGLE_PLAY_URL } from '@/lib/site';
import { Badge, Button, Container, nb, Shot } from './ui';

/** «На телефоне» (§4.7): the web app on phones today, Android in Google Play, iPhone soon — one dark-blue panel, three phones. */
export function PhoneSection({ locale }: { locale: Locale }) {
  const t = getHome(locale);
  const p = t.phone;
  return (
    <section id="mobile" aria-labelledby="mobile-title" className="section">
      <Container>
        <div className="phone-panel">
          <div className="phone-copy">
            <Badge tone="solid" className="phone-corner">{p.badge}</Badge>
            <h2 id="mobile-title" className="h2">
              {p.title}
            </h2>
            <p className="lead">{nb(p.text)}</p>
            <p className="phone-app">{nb(p.appText)}</p>
            <div className="phone-actions">
              <Button href={GOOGLE_PLAY_URL} external variant="primary" size="md">
                {p.play}
              </Button>
              <Button href={APP_URL} variant="secondary" size="md">
                {t.nav.openWeb}
              </Button>
            </div>
          </div>
          <ul className="phone-shots">
            {p.shots.map((scene) => (
              <li key={scene}>
                <Shot scene={scene} locale={locale} alt={t.alts[scene]} sizes="(min-width: 1024px) 220px, 28vw" phone />
              </li>
            ))}
          </ul>
        </div>
      </Container>
    </section>
  );
}
