import java.util.Properties

plugins {
    id("com.android.application")
}

val local = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}
val releaseCredentials = listOf("DSH_ANDROID_KEYSTORE", "DSH_ANDROID_STORE_PASSWORD", "DSH_ANDROID_KEY_ALIAS", "DSH_ANDROID_KEY_PASSWORD")
    .associateWith { providers.environmentVariable(it).orNull }
val hasAnyReleaseCredential = releaseCredentials.values.any { it != null }
val hasAllReleaseCredentials = releaseCredentials.values.all { !it.isNullOrBlank() }
if (hasAnyReleaseCredential && !hasAllReleaseCredentials) error("All DSH_ANDROID_* release signing variables must be set together")

android {
    namespace = "dev.dsh.remoteexec.mobile"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.dsh.remoteexec.mobile"
        minSdk = 19
        targetSdk = 35
        versionCode = 2
        versionName = "0.2.0"
        buildConfigField("String", "UNIFIEDPUSH_VAPID_PUBLIC_KEY", "\"${local.getProperty("unifiedpush.vapidPublicKey", "")}\"")
    }

    flavorDimensions += "push"
    productFlavors {
        create("preview") {
            dimension = "push"
            applicationIdSuffix = ".preview"
            versionNameSuffix = "-preview"
        }
        create("unifiedpush") { dimension = "push" }
    }

    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    signingConfigs {
        create("release") {
            if (hasAllReleaseCredentials) {
                storeFile = file(releaseCredentials.getValue("DSH_ANDROID_KEYSTORE")!!)
                storePassword = releaseCredentials.getValue("DSH_ANDROID_STORE_PASSWORD")
                keyAlias = releaseCredentials.getValue("DSH_ANDROID_KEY_ALIAS")
                keyPassword = releaseCredentials.getValue("DSH_ANDROID_KEY_PASSWORD")
            }
        }
    }
    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            if (hasAllReleaseCredentials) signingConfig = signingConfigs.getByName("release")
        }
    }
}

dependencies {
    add("unifiedpushImplementation", "org.unifiedpush.android:connector:3.3.6")
}
