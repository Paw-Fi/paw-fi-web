import * as m from "framer-motion/m";
import { useDeviceType } from "@/hooks/use-device-type";
import { Marquee } from "@/components/ui/marquee";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  useHomepageTestimonials,
  HomepageTestimonial,
} from "@/hooks/use-homepage-testimonials";
import { useLocalized, useT } from "@/i18n/react";

// Testimonials data from the mockup
const testimonialsDataMessages: HomepageTestimonial[] = [
  {
    id: "mock-1",
    name: "t:home.early_user",
    quote:
      "t:home.from_signing_up_and_watching_your_first",
    avatar_url: undefined,
  },
  {
    id: "mock-2",
    name: "t:home.early_user",
    quote:
      "t:home.from_signing_up_and_watching_your_first",
    avatar_url: undefined,
  },
];

export default function TestimonialsSection() {
  const t = useT("home");
  const testimonialsData = useLocalized(testimonialsDataMessages);
  const { isMobile } = useDeviceType();
  const { data, isLoading } = useHomepageTestimonials();

  const testimonials: HomepageTestimonial[] =
    data && data.length > 0 ? data : testimonialsData;

  return (
    <section className="from-background to-background/80 relative z-10 flex min-h-screen items-center justify-center bg-gradient-to-br px-4 py-16 sm:px-6 lg:px-8">
      <div className="mx-auto w-full max-w-6xl">
        {/* Section Header */}
        <div className="mb-16 text-center">
          {isMobile ? (
            <h2 className="text-foreground font-lato mb-6 text-3xl leading-tight font-bold sm:text-4xl md:text-5xl">
              {t("what_people_are_saying")}
            </h2>
          ) : (
            <m.h2
              className="text-foreground font-lato mb-6 text-3xl leading-tight font-bold sm:text-4xl md:text-5xl"
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.6 }}
              viewport={{ once: true }}
            >
              {t("what_people_are_saying")}
            </m.h2>
          )}
        </div>

        {/* Testimonials Grid */}
        <div className="mt-8">
          {isLoading ? (
            <div className="flex items-center justify-center py-12">
              <div className="border-primary h-8 w-8 animate-spin rounded-full border-b-2" />
            </div>
          ) : (
            <Marquee pauseOnHover className="[--duration:40s]">
              {testimonials.map((testimonial) => (
                <m.div
                  key={testimonial.id}
                  className="border-border mx-4 flex max-w-md flex-col gap-4 rounded-2xl border bg-white/80 p-6 shadow-lg backdrop-blur-xl dark:bg-slate-900/80"
                >
                  <p className="text-muted-foreground font-lato text-lg leading-relaxed">
                    "{testimonial.quote}"
                  </p>
                  <div className="flex items-center gap-4">
                    <Avatar className="h-12 w-12">
                      {testimonial.avatar_url ? (
                        <AvatarImage
                          src={testimonial.avatar_url}
                          alt={testimonial.name}
                        />
                      ) : null}
                      <AvatarFallback>
                        {testimonial.name
                          .split(" ")
                          .map((n) => n[0])
                          .join("")}
                      </AvatarFallback>
                    </Avatar>
                    <div>
                      <h4 className="text-foreground font-lato font-semibold">
                        {testimonial.name}
                      </h4>
                      <p className="text-muted-foreground font-lato text-sm">
                        {t("user")}
                      </p>
                    </div>
                  </div>
                </m.div>
              ))}
            </Marquee>
          )}
        </div>

        {/* Social Proof Metrics */}
        <m.div
          className="mt-16 flex flex-wrap justify-center gap-8 text-center"
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.4 }}
          viewport={{ once: true }}
        >
          <div className="flex flex-col items-center">
            <div className="text-primary mb-2 text-3xl font-bold">
              {t("chat_first")}
            </div>
            <div className="text-muted-foreground text-sm">
              {t("budget_from_whatsapp_and_telegram")}
            </div>
          </div>
          <div className="flex flex-col items-center">
            <div className="text-primary mb-2 text-3xl font-bold">
              {t("review_first")}
            </div>
            <div className="text-muted-foreground text-sm">
              {t("confirm_details_before_saving")}
            </div>
          </div>
          <div className="flex flex-col items-center">
            <div className="text-primary mb-2 text-3xl font-bold">{t("pockets")}</div>
            <div className="text-muted-foreground text-sm">
              {t("envelope_style_budgeting")}
            </div>
          </div>
          <div className="flex flex-col items-center">
            <div className="text-primary mb-2 text-3xl font-bold">
              {t("households")}
            </div>
            <div className="text-muted-foreground text-sm">
              {t("shared_views_for_couples")}
            </div>
          </div>
        </m.div>
      </div>
    </section>
  );
}
