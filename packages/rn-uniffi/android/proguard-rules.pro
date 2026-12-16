# JNI looks up the two bridge methods by the names exported in cpp-adapter.cpp.
-keepclasseswithmembernames,includedescriptorclasses class com.kizunasync.rnuniffi.RnUniffiModule {
    native <methods>;
}
