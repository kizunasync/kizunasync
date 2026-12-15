import { GlobalRegistrator } from '@happy-dom/global-registrator'

/** A DOM for @testing-library/react, imported by the hook tests before the library. */
if (!GlobalRegistrator.isRegistered) {
  GlobalRegistrator.register()
}
