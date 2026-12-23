package app.everybox.mailnative

import org.junit.Assert.assertEquals
import org.junit.Test

class NotificationTitleTest {

  @Test
  fun aSignInCodeIsTitledByTheDomainItCameFrom() {
    assertEquals("Sign-in code from evil.example", signInCodeTitle("noreply@Evil.Example"))
    assertEquals("Sign-in code from …aaaaaaaaaaaaaaaa.evil.example", signInCodeTitle("x@paypal.com.${"a".repeat(60)}.evil.example"))
    assertEquals("Sign-in code", signInCodeTitle(""))
  }
}
